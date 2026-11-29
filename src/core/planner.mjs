/**
 * 内存计划与准入控制。
 *
 * 规划粒度为“根存储槽位”：同一根的视图、各生成代都落在同一槽位内，天然避免别名踩踏。
 * 槽位起始按设备 align 对齐；任何时刻所有槽位占用之和不得超过设备 bytes；
 * 同时活动的请求实例数不得超过 maxActive（可同时活动的批次数）。
 *
 * 对一条新请求，按策略顺序评估三种排法：
 *   wait  可等待：等占用槽位的活跃区间自然到期（给出等待 tick、阻塞者与原因）
 *   swap  可局部换空间：把可搬移的占用临时换出到暂存区再复用（给出搬移代价）
 *   reject 必须拒发：无法同时保持输出可读性与内存上限，拒关联片段；独立路径继续
 */

import { analyzeLiveness, closeOpenRanges, intervalsOverlap } from './liveness.mjs';

const INF = Infinity;

export class Device {
  constructor(spec) {
    this.id = spec.id;
    this.bytes = spec.bytes;
    this.align = spec.align ?? 1;
    this.maxActive = spec.maxActive ?? 1;
  }
}

/**
 * 场景：设备 + 一组请求实例（同一图或不同图）。
 */
export class Scenario {
  constructor() {
    /** @type {Map<string, Device>} */
    this.devices = new Map();
    /** @type {Array<{graph:import('./ir.mjs').Graph, inst:object, fragments?:string[][]}>} */
    this.requests = [];
    /** 外部事件计划：{requestId:{readDone:{},releases:{}}} */
    this.eventPlan = new Map();
  }

  addDevice(spec) { this.devices.set(spec.id, new Device(spec)); return this; }

  /**
   * @param {import('./ir.mjs').Graph} graph
   * @param {object} inst 实例规格（id/arrivalTick/choiceOf/cancelTick/readDone/releases）
   * @param {object} [opts]
   * @param {string[][]} [opts.fragments] 关联片段（每个片段是根张量 id 列表）；整体不可放时只拒片段
   * @param {string} [opts.deviceId] 绑定设备
   */
  addRequest(graph, inst, opts = {}) {
    this.requests.push({
      graph, inst,
      fragments: opts.fragments ?? [],
      deviceId: opts.deviceId ?? this.devices.keys().next().value,
      independent: opts.independent ?? false,
    });
    this.eventPlan.set(inst.id, { readDone: inst.readDone ?? {}, releases: inst.releases ?? {} });
    return this;
  }
}

const alignUp = (n, a) => Math.ceil(n / a) * a;

/**
 * 为单个请求生成全局刻度上的存储区间（合并外部事件计划，闭合开放区间）。
 */
export function buildGlobalRanges(graph, inst, eventPlan) {
  const planned = eventPlan ?? { readDone: inst.readDone ?? {}, releases: inst.releases ?? {} };
  const result = analyzeLiveness(graph, inst);
  closeOpenRanges(result, planned);
  // 仍然开放的区间（缺 read_done/release）：规划时视为不可复用，保持到无穷
  return result;
}

function rootSize(graph, root) {
  return graph.tensors.get(root).bytes;
}

/**
 * 槽位分配器：槽位是设备地址空间中的一段对齐保留区，内部按 [偏移,时间) 二维占用。
 * 同一槽位允许：时间错峰复用（区间不重叠）、互斥分支不相交复用、以及字节偏移共存。
 */
class SlotTable {
  constructor(device) {
    this.device = device;
    /** @type {Array<{slotId:number, base:number, size:number, cells:Array, occupants:Array}>}
     *  cell = {start,end,off,size,graph,root,instance} */
    this.slots = [];
    this.usedHighWater = 0;
  }

  static disjoint(graphA, rootA, graphB, rootB, disjointIndex) {
    if (graphA !== graphB) return false;
    const set = disjointIndex.get(rootA);
    return set ? set.has(rootB) : false;
  }

  /** 在某槽内找一个与 range 时间兼容、且字节区间不撞车的对齐偏移 */
  _findOffsetInSlot(slot, graph, root, range, size, ctx) {
    const align = this.device.align;
    // 时间交叠的既有 cell 才构成字节约束；互斥分支不相交的 cell 忽略
    const blocking = slot.cells.filter(c =>
      intervalsOverlap(c, range) &&
      !SlotTable.disjoint(graph, root, c.graph, c.root, ctx.disjointIndex));
    let off = 0;
    while (off + size <= slot.size) {
      const clash = blocking.some(c => off < c.off + c.size && c.off < off + size);
      if (!clash) return off;
      // 跳到当前阻挡 cell 之后的对齐边界
      const ahead = blocking
        .filter(c => c.off + c.size > off)
        .reduce((m, c) => Math.max(m, c.off + c.size), off);
      off = alignUp(ahead, align);
    }
    return -1;
  }

  /**
   * @returns {{slotId:number, base:number, reused:boolean}|null} null 表示容量不足
   */
  place(graph, root, range, ctx) {
    const size = alignUp(rootSize(graph, root), this.device.align);
    // 1) 既有槽位内找兼容偏移
    for (const slot of this.slots) {
      if (alignUp(slot.size, this.device.align) < size) continue;
      const off = this._findOffsetInSlot(slot, graph, root, range, size, ctx);
      if (off >= 0) {
        slot.cells.push({ start: range.start, end: range.end, off, size, graph, root, instance: range.instance });
        slot.occupants.push({ graph, root, range, instance: range.instance, offset: off });
        return { slotId: slot.slotId, base: slot.base + off, reused: true };
      }
    }
    // 2) 已保留槽位之间的对齐空洞
    const sorted = [...this.slots].sort((a, b) => a.base - b.base);
    let cursor = 0;
    for (const slot of sorted) {
      const cand = alignUp(cursor, this.device.align);
      if (cand + size <= slot.base) return this._open(cand, size, graph, root, range, 0);
      cursor = slot.base + alignUp(slot.size, this.device.align);
    }
    // 3) 水位之上新开
    const base = alignUp(this.usedHighWater, this.device.align);
    if (base + size > this.device.bytes) return null;
    return this._open(base, size, graph, root, range, 0);
  }

  _open(base, size, graph, root, range, off) {
    const slotId = this.slots.length;
    this.slots.push({
      slotId, base, size,
      cells: [{ start: range.start, end: range.end, off, size, graph, root, instance: range.instance }],
      occupants: [{ graph, root, range, instance: range.instance, offset: off }],
    });
    this.usedHighWater = Math.max(this.usedHighWater, base + size);
    return { slotId, base, reused: false };
  }

  totalReserved() {
    return this.slots.reduce((s, x) => s + alignUp(x.size, this.device.align), 0);
  }
}

/**
 * 建立“互斥不相交根”索引：root -> Set(可安全共用的其它根)
 */
export function buildDisjointIndex(graph) {
  const idx = new Map();
  for (const p of graph.disjointPairs ?? []) {
    if (!idx.has(p.a)) idx.set(p.a, new Set());
    if (!idx.has(p.b)) idx.set(p.b, new Set());
    idx.get(p.a).add(p.b);
    idx.get(p.b).add(p.a);
  }
  return idx;
}

/**
 * 规划驱动器：按到达顺序逐条准入请求，产出完整决策轨迹。
 */
export class Planner {
  /**
   * @param {Scenario} scenario
   * @param {object} [opts]
   * @param {string[]} [opts.policyOrder] 策略尝试顺序，默认 ['wait','swap','reject']
   * @param {number} [opts.stagingBytes] 换出暂存区容量（独立于设备主池），默认设备 25%
   */
  constructor(scenario, opts = {}) {
    this.scenario = scenario;
    this.policyOrder = opts.policyOrder ?? ['wait', 'swap', 'reject'];
    this.stagingBytes = opts.stagingBytes ?? null;
    /** 设备 -> 槽位表 */
    this.tables = new Map();
    for (const [id, d] of scenario.devices) this.tables.set(id, new SlotTable(d));
    /** 实例 -> 已分配根 -> 槽位描述 */
    this.assignments = new Map();
    /** 已准入且仍活动的实例数时间线（用区间近似计数） */
    this.activeIntervals = [];
    /** 实例 id -> 该实例的活跃性结果（用于判断持有者可搬移性） */
    this.livenessByInstance = new Map();
    /** 图对象 -> 该图的静态互斥不相交索引（图级属性，跨实例共享） */
    this.disjointByGraph = new Map();
    /** 全部换出记录（跨决策累积），供执行器把在飞读取改道到暂存槽 */
    this.allSwaps = [];
    this.decisions = [];
  }

  _disjointIndexFor(graph, liveness) {
    if (!this.disjointByGraph.has(graph)) {
      this.disjointByGraph.set(graph, buildDisjointIndex({ disjointPairs: liveness.disjointPairs }));
    }
    return this.disjointByGraph.get(graph);
  }

  countActiveAt(tick) {
    return this.activeIntervals.filter(i => i.start <= tick && tick < i.end).length;
  }

  run() {
    const ordered = [...this.scenario.requests].sort(
      (a, b) => (a.inst.arrivalTick ?? 0) - (b.inst.arrivalTick ?? 0),
    );
    for (const req of ordered) this._admit(req);
    return {
      decisions: this.decisions,
      slots: this._exportSlots(),
      assignments: this.exportAssignments(),
      swaps: this.allSwaps,
      highWater: Object.fromEntries([...this.tables].map(([id, t]) => [id, t.usedHighWater])),
    };
  }

  _admit(req) {
    const { graph, inst } = req;
    const device = this.scenario.devices.get(req.deviceId);
    const table = this.tables.get(req.deviceId);
    const liveness = buildGlobalRanges(graph, inst, this.scenario.eventPlan.get(inst.id));
    this.livenessByInstance.set(inst.id, { graph, liveness });
    const disjointIndex = this._disjointIndexFor(graph, liveness);
    const ctx = { disjointIndex };

    const decision = {
      request: inst.id,
      arrivalTick: inst.arrivalTick ?? 0,
      device: device.id,
      liveness,
      fragmentResults: [],
    };

    // 0) 并发批次数上限
    if (this.countActiveAt(inst.arrivalTick) >= device.maxActive) {
      decision.kind = 'reject';
      decision.reason = `并发批次上限 maxActive=${device.maxActive} 已满`;
      decision.cost = { delayedTicks: INF, swaps: [] };
      decision.fragmentResults = this._rejectFragments(req, liveness, '并发上限');
      this.decisions.push(decision);
      return decision;
    }

    // 1) 直接尝试放置
    const direct = this._tryPlace(table, graph, liveness, ctx);
    if (direct.ok) {
      this._commit(inst, liveness, direct, req);
      decision.kind = 'admit';
      decision.plan = direct.plan;
      decision.cost = { delayedTicks: 0, swaps: [] };
      this.decisions.push(decision);
      return decision;
    }

    // 2) 按策略顺序评估 wait / swap / reject
    const options = {
      wait: () => this._evaluateWait(table, graph, liveness, ctx, direct.overflow),
      swap: () => this._evaluateSwap(device, table, graph, liveness, ctx, direct.overflow),
      reject: () => this._evaluateReject(req, liveness, direct.overflow),
    };
    for (const policy of this.policyOrder) {
      const candidate = options[policy]();
      if (candidate.feasible) {
        if (policy === 'wait') {
          // 等待后重试放置
          const shifted = this._shiftLiveness(liveness, candidate.delayedTicks);
          const retry = this._tryPlace(table, graph, shifted, ctx);
          if (retry.ok) {
            this._commit(inst, shifted, retry, req);
            decision.kind = 'wait';
            decision.plan = retry.plan;
            decision.startDelay = candidate.delayedTicks;
            decision.effectiveArrival = (inst.arrivalTick ?? 0) + candidate.delayedTicks;
            decision.cost = { delayedTicks: candidate.delayedTicks, swaps: [], blockers: candidate.blockers };
            decision.reason = candidate.reason;
            this.decisions.push(decision);
            return decision;
          }
          candidate.feasible = false;
          candidate.retryOverflow = retry.overflow;
        } else if (policy === 'swap') {
          this._applySwaps(table, candidate.swaps, inst.arrivalTick);
          const retry = this._tryPlace(table, graph, liveness, ctx);
          if (retry.ok) {
            this._commit(inst, liveness, retry, req, candidate.swaps);
            for (const s of candidate.swaps) {
              this.allSwaps.push({ ...s, device: device.id, beneficiary: inst.id });
            }
            decision.kind = 'swap';
            decision.plan = retry.plan;
            decision.cost = {
              delayedTicks: 0,
              swaps: candidate.swaps,
              stagingBytes: candidate.stagingUsed,
            };
            decision.reason = candidate.reason;
            this.decisions.push(decision);
            return decision;
          }
        } else {
          this._commitRejection(inst, liveness, candidate, req);
          decision.kind = 'reject';
          decision.fragmentResults = candidate.fragmentResults;
          decision.cost = { delayedTicks: INF, swaps: [] };
          decision.reason = candidate.reason;
          this.decisions.push(decision);
          return decision;
        }
      }
    }

    // 所有策略均不可行：整体拒发，独立路径不受影响
    decision.kind = 'reject';
    decision.reason = '等待与局部换空间均无法在容量内保持既有输出可读';
    decision.fragmentResults = this._rejectFragments(req, liveness, decision.reason);
    this.decisions.push(decision);
    return decision;
  }

  /** 尝试把该实例所有根区间放入槽位；任一失败即整体回滚，保持槽位表干净 */
  _tryPlace(table, graph, liveness, ctx) {
    const plan = new Map();
    const placedCells = []; // 本次成功放置的 cell，失败时回滚
    const overflow = [];
    // 先放大根，降低碎片
    const roots = [...new Set(liveness.liveRanges.map(r => r.root))]
      .map(root => ({ root, size: rootSize(graph, root) }))
      .sort((a, b) => b.size - a.size);
    for (const { root } of roots) {
      const rootRanges = liveness.liveRanges.filter(r => r.root === root);
      const first = rootRanges[0];
      const before = table.slots.length;
      const placed = table.place(graph, root, first, ctx);
      if (!placed) {
        overflow.push({
          root, bytes: rootSize(graph, root),
          blockers: this._findBlockers(table, graph, root, first, ctx),
        });
        // 回滚本次已放置的内容
        for (const c of placedCells) {
          const slot = table.slots[c.slotId];
          if (slot) slot.cells = slot.cells.filter(x => x !== c.cell);
        }
        plan.clear();
        return { ok: false, plan, overflow };
      }
      plan.set(root, placed);
      const slot = table.slots[placed.slotId ?? before];
      if (slot) placedCells.push({ slotId: placed.slotId, cell: slot.cells.at(-1) });
    }
    return { ok: overflow.length === 0, plan, overflow };
  }

  _findBlockers(table, graph, root, range, ctx) {
    const out = [];
    for (const slot of table.slots) {
      for (const o of slot.occupants) {
        if (intervalsOverlap(o.range, range) &&
            !SlotTable.disjoint(graph, root, o.graph, o.root, ctx.disjointIndex)) {
          out.push({ slot: slot.slotId, holderRoot: o.root, holderInstance: o.instance, until: o.range.end });
        }
      }
    }
    return out;
  }

  _evaluateWait(table, graph, liveness, ctx, overflow) {
    // 可等待条件：每个放不下的根，其阻塞区间都有有限结束 tick
    const arrival = liveness.shift;
    let maxWait = 0;
    const blockers = [];
    for (const ob of overflow) {
      let rootWait = 0;
      for (const blk of ob.blockers) {
        if (blk.until === INF || blk.until === null) {
          return { feasible: false, reason: `槽位 ${blk.slot} 被 ${blk.holderInstance} 的 ${blk.holderRoot} 无限期占用（缺 read_done/release）` };
        }
        // 等待量是相对“当前请求到达时刻”的全局差值
        rootWait = Math.max(rootWait, blk.until - arrival);
        blockers.push(blk);
      }
      maxWait = Math.max(maxWait, rootWait);
    }
    return {
      feasible: maxWait > 0,
      delayedTicks: maxWait,
      blockers,
      reason: `推迟 ${maxWait} tick 后，${blockers.length} 个阻塞区间自然到期，可复用其槽位`,
    };
  }

  /** 判断某 (实例,根) 是否可搬移：持久且未标记 relocatable 的出逃输出不可搬移 */
  _isRelocatable(holderInstance, holderRoot) {
    const entry = this.livenessByInstance.get(holderInstance);
    if (!entry) return true;
    const esc = entry.liveness.escaping.find(e => e.root === holderRoot);
    if (!esc) return true; // 普通临时存储，可搬移
    return esc.relocatable === true;
  }

  _evaluateSwap(device, table, graph, liveness, ctx, overflow) {
    // 默认暂存区取设备一半，足以容纳一个典型中等根；可由 opts.stagingBytes 覆盖
    const stagingCap = this.stagingBytes ?? Math.floor(device.bytes * 0.5);
    const swaps = [];
    let stagingUsed = 0;
    const seen = new Set();
    const neededRoots = new Set(overflow.map(o => o.root));

    // 直接扫描槽位 cells：找出与待放根在时间交叠、字节相碰的占用
    for (const slot of table.slots) {
      for (const cell of slot.cells) {
        // 只关心与某个放不下根相关的阻挡
        let blocksAny = false;
        for (const need of neededRoots) {
          const needRange = liveness.liveRanges.find(r => r.root === need);
          if (!needRange) continue;
          if (intervalsOverlap(cell, needRange) &&
              !SlotTable.disjoint(graph, need, cell.graph, cell.root, ctx.disjointIndex)) {
            blocksAny = true;
            break;
          }
        }
        if (!blocksAny) continue;
        const key = `${slot.slotId}:${cell.root}:${cell.instance}:${cell.off}`;
        if (seen.has(key)) continue;
        seen.add(key);

        if (!this._isRelocatable(cell.instance, cell.root)) {
          return { feasible: false,
            reason: `${cell.instance} 的持久输出 ${cell.root} 不可搬移，换出会破坏其可读性` };
        }
        const cost = alignUp(cell.size, device.align);
        if (stagingUsed + cost > stagingCap) {
          return { feasible: false,
            reason: `暂存区容量 ${stagingCap} 不足以容纳换出（还需 ${cost} 字节）` };
        }
        stagingUsed += cost;
        swaps.push({
          slot: slot.slotId, root: cell.root, instance: cell.instance,
          offset: cell.off, bytes: cost,
          outTick: liveness.shift, backTick: cell.end,
        });
      }
    }
    return {
      feasible: swaps.length > 0,
      swaps, stagingUsed,
      reason: `局部换出 ${swaps.length} 个占用到暂存区（共 ${stagingUsed} 字节），原槽位即时可复用，租约到期换回`,
    };
  }

  _evaluateReject(req, liveness, overflow) {
    // 片段级拒发：只拒与溢出根关联的片段，其余片段与独立路径继续
    const fragmentResults = this._rejectFragments(req, liveness, '容量不足且无法等待/换出', overflow);
    const allRejected = fragmentResults.length && fragmentResults.every(f => f.status === 'rejected');
    return {
      feasible: true, // reject 始终是可行的兜底策略
      fragmentResults,
      reason: allRejected
        ? '全部关联片段超出设备容量，拒发该请求；其它独立请求路径继续'
        : `仅拒发 ${fragmentResults.filter(f => f.status === 'rejected').length} 个关联片段，独立路径保持运行`,
    };
  }

  _rejectFragments(req, liveness, why, overflow = null) {
    if (!req.fragments.length) {
      return [{ fragment: null, roots: [...new Set(liveness.liveRanges.map(r => r.root))], status: 'rejected', reason: why }];
    }
    const badRoots = new Set((overflow ?? []).map(o => o.root));
    return req.fragments.map(roots => {
      const hit = roots.some(r => badRoots.has(r));
      return {
        fragment: roots, roots,
        status: badRoots.size === 0 || hit ? 'rejected' : 'admitted',
        reason: hit || badRoots.size === 0 ? why : '与溢出片段无关联，独立继续',
      };
    });
  }

  _applySwaps(table, swaps, tick) {
    table.pendingSwapBack = table.pendingSwapBack ?? [];
    for (const s of swaps) {
      const slot = table.slots[s.slot];
      if (!slot) continue;
      // 移除被换出的 cell（按实例/根/偏移/区间匹配）
      const cellIdx = slot.cells.findIndex(c =>
        c.root === s.root && c.instance === s.instance && c.off === s.offset);
      if (cellIdx >= 0) {
        const [cell] = slot.cells.splice(cellIdx, 1);
        cell.swappedOut = { at: tick, backAt: s.backTick };
        table.pendingSwapBack.push(cell);
      }
      // 同步移除 occupants 中的对应记录
      const occIdx = slot.occupants.findIndex(o =>
        o.root === s.root && o.instance === s.instance && (o.offset ?? 0) === s.offset);
      if (occIdx >= 0) {
        const [occ] = slot.occupants.splice(occIdx, 1);
        occ.swappedOut = { at: tick, backAt: s.backTick };
      }
    }
  }

  _shiftLiveness(liveness, ticks) {
    const clone = structuredClone(liveness);
    const shift = v => (v === null || v === INF ? v : v + ticks);
    clone.shift += ticks;
    for (const r of clone.liveRanges) { r.start = shift(r.start); r.end = shift(r.end); }
    for (const t of clone.timeline) { t.start = shift(t.start); t.finish = shift(t.finish); }
    return clone;
  }

  _commit(inst, liveness, placement, req, swaps = []) {
    this.assignments.set(inst.id, {
      graph: req.graph,
      roots: placement.plan,
      swaps,
    });
    const starts = liveness.liveRanges.map(r => r.start);
    const ends = liveness.liveRanges.map(r => r.end).filter(e => e !== INF);
    this.activeIntervals.push({
      instance: inst.id,
      start: Math.min(...starts),
      end: ends.length ? Math.max(...ends) : INF,
    });
  }

  _commitRejection(inst, liveness, candidate, req) {
    this.assignments.set(inst.id, {
      graph: req.graph, rejected: true,
      fragmentResults: candidate.fragmentResults,
    });
  }

  _exportSlots() {
    const out = {};
    for (const [deviceId, table] of this.tables) {
      out[deviceId] = table.slots.map(s => ({
        slotId: s.slotId,
        base: s.base,
        bytes: s.size,
        occupants: s.occupants.map(o => ({
          instance: o.instance, root: o.root,
          from: o.range.start, until: o.range.end === INF ? null : o.range.end,
          swappedOut: o.swappedOut ?? null,
        })),
      }));
    }
    return out;
  }

  /** 每实例 -> 根 -> {slotId, base}，供执行器直接落位 */
  exportAssignments() {
    const out = {};
    for (const [instanceId, a] of this.assignments) {
      if (a.rejected) {
        out[instanceId] = { rejected: true, fragmentResults: a.fragmentResults, roots: {} };
        continue;
      }
      out[instanceId] = {
        rejected: false,
        roots: Object.fromEntries([...a.roots.entries()].map(([root, slot]) => [
          root, { slotId: slot.slotId, base: slot.base },
        ])),
      };
    }
    return out;
  }
}
