/**
 * 本地执行验证器：离散事件驱动，真实演练槽位复用，检测读到被覆盖内容。
 *
 * 两种分配模式：
 *   safe  使用 Planner 的计划（尊重异步租约、出逃、取消语义、互斥分支与容量）
 *   naive 只按算子返回时间复用（无视仍在飞行的异步读取与未释放的持久输出），
 *         用于复现“持久输出读到下一条草稿”的事故，并给出对照证据
 *
 * 写冲突判定（半开区间端点相接不算冲突）：
 *   - 槽位内仍有未结束读者（同步窗口 / async lease / 出逃读者）即写入 => read-after-overwrite
 *   - 同根不同代生命周期交叠 => generation-overlap
 *   - 任意时刻已对齐保留总量超过设备 bytes => capacity-overflow
 */

import { analyzeLiveness } from './liveness.mjs';

const INF = Infinity;
const alignUp = (n, a) => Math.ceil(n / a) * a;

/**
 * @param {import('./planner.mjs').Scenario} scenario
 * @param {object} [opts]
 * @param {'safe'|'naive'} [opts.mode]
 * @param {object} [opts.plan] Planner.run() 的结果（safe 模式使用）
 */
export function simulate(scenario, opts = {}) {
  const mode = opts.mode ?? 'safe';
  const events = [];
  const hazards = [];
  const trajectory = [];

  /** 每实例执行分析（保留开放区间，由事件在运行中闭合） */
  const perInstance = new Map();
  for (const req of scenario.requests) {
    const liveness = analyzeLiveness(req.graph, req.inst);
    perInstance.set(req.inst.id, { req, liveness });
  }

  /** 设备 -> 槽位状态：device -> DeviceRuntime */
  const devices = new Map();
  for (const [id, d] of scenario.devices) {
    devices.set(id, new DeviceRuntime(d, mode, hazards, events));
  }

  // safe 模式：把计划槽位与每实例分配预置给运行时（按区间占用）
  const plannedAssignments = mode === 'safe' ? (opts.plan?.assignments ?? {}) : {};
  /** 换出改道表：instance::root -> stagingSlotId（在飞读取重定向到此槽） */
  const swapRedirect = new Map();
  /** 延迟到 outTick 执行的迁移任务 */
  const pendingSwapJobs = [];
  if (mode === 'safe' && opts.plan) {
    for (const [deviceId, slots] of Object.entries(opts.plan.slots)) {
      const rt = devices.get(deviceId);
      rt.importPlan(slots);
      rt.assignments = plannedAssignments;
    }
    // 先开暂存槽；迁移动作在 outTick 时刻才执行（那时在飞读者已登记）
    for (const s of opts.plan.swaps ?? []) {
      const rt = devices.get(s.device);
      const stagingSlotId = rt.openStagingSlot(s.bytes, s.instance, s.root);
      swapRedirect.set(`${s.instance}::${s.root}`, {
        slotId: stagingSlotId, outTick: s.outTick, backTick: s.backTick,
      });
      pendingSwapJobs.push({ sw: s, rt, stagingSlotId });
    }
  }

  /** 未来事件堆（按 tick，再按优先级）。
   *  优先级 0 = 算子生命周期（开始/结束、租约登记、换出迁移），
   *  优先级 1 = 控制事件（到达、取消、read_done、release），保证同 tick 内先登记在飞读取。 */
  const queue = [];
  const scheduleAt = (tick, fn, tag, priority = 1) => queue.push({ tick, fn, tag, priority });
  const orderJobs = () => queue.sort((a, b) => a.tick - b.tick || a.priority - b.priority);

  // 换出迁移事件（在 outTick 执行，确保被换出实例的读者已登记）
  for (const job of pendingSwapJobs) {
    const { sw, rt, stagingSlotId } = job;
    scheduleAt(sw.outTick, () => {
      rt.migrateInFlightReads(sw.instance, sw.root, sw.slot, stagingSlotId, sw.outTick);
      events.push({ tick: sw.outTick, kind: 'swap_out', instance: sw.instance,
        tensor: sw.root, fromSlot: sw.slot, toSlot: stagingSlotId, backTick: sw.backTick,
        beneficiary: sw.beneficiary });
    }, `swap-out:${sw.instance}:${sw.root}`, 0);
  }

  // 注入请求到达、取消、外部回执事件
  for (const [id, { req, liveness }] of perInstance) {
    scheduleAt(req.inst.arrivalTick ?? 0, () => beginRequest(id), `arrive:${id}`);
    if (req.inst.cancelTick !== undefined && req.inst.cancelTick !== null) {
      scheduleAt(req.inst.cancelTick, () => onCancel(id), `cancel:${id}`);
    }
    for (const [tensor, tick] of Object.entries(req.inst.readDone ?? {})) {
      scheduleAt(tick, () => onReadDone(id, tensor), `read_done:${id}:${tensor}`);
    }
    for (const [tensor, tick] of Object.entries(req.inst.releases ?? {})) {
      scheduleAt(tick, () => onRelease(id, tensor), `release:${id}:${tensor}`);
    }
  }

  /** 实例运行态 */
  const runtime = new Map();

  function beginRequest(id) {
    const { req, liveness } = perInstance.get(id);
    const rt = devices.get(req.deviceId);
    const decision = opts.plan?.decisions?.find(d => d.request === id);
    const rejected = decision?.kind === 'reject';
    const startDelay = (mode === 'safe' && decision?.startDelay) ? decision.startDelay : 0;
    if (startDelay > 0) {
      // 整体后移实例时间线，使执行与规划的等待承诺一致
      liveness.shift += startDelay;
      for (const t of liveness.timeline) { t.start += startDelay; t.finish += startDelay; }
      events.push({ tick: req.inst.arrivalTick ?? 0, kind: 'request', instance: id, rejected,
        delayedTo: (req.inst.arrivalTick ?? 0) + startDelay });
    } else {
      events.push({ tick: req.inst.arrivalTick ?? 0, kind: 'request', instance: id, rejected });
    }
    const state = {
      id, req, liveness, rt,
      pc: 0,
      cancelled: false,
      activeReads: new Map(), // tensor -> [{kind, until, op}]
      slotOf: new Map(),      // root -> {slotId, base, generation:Map}
      generation: new Map(),  // root -> gen
      finished: false,
      rejected,
    };
    runtime.set(id, state);
    if (rejected) {
      events.push({ tick: req.inst.arrivalTick ?? 0, kind: 'rejected', instance: id,
        reason: '规划期拒发（独立路径继续）' });
      state.finished = true;
      return;
    }
    pump(state);
  }

  function onCancel(id) {
    const state = runtime.get(id);
    if (!state || state.finished) return;
    state.cancelled = true;
    const pending = state.liveness.timeline
      .filter(t => t.cancelled)
      .map(t => t.op);
    events.push({
      tick: state.req.inst.cancelTick, kind: 'cancel_ack', instance: id,
      detail: '仅表示停止提交新算子；已在飞行的异步读取继续',
      stoppedOps: pending,
      activeLeases: collectLeaseDescriptors(state),
    });
    pump(state);
  }

  function onReadDone(id, tensor) {
    const state = runtime.get(id);
    if (!state) return;
    const list = state.activeReads.get(tensor);
    if (list) {
      const before = list.length;
      state.activeReads.set(tensor, list.filter(r => r.kind !== 'async-lease'));
      events.push({ tick: currentTick, kind: 'read_done', instance: id, tensor, closed: before });
    }
    state.rt.releaseRead(id, tensor, currentTick);
    pump(state);
  }

  function onRelease(id, tensor) {
    const state = runtime.get(id);
    if (!state) return;
    state.rt.releaseRead(id, tensor, currentTick);
    events.push({ tick: currentTick, kind: 'release', instance: id, tensor });
    pump(state);
  }

  let currentTick = 0;

  function pump(state) {
    const exec = state.liveness.timeline.filter(t => !t.cancelled);
    while (state.pc < exec.length) {
      const step = exec[state.pc];
      if (state.cancelled && step.start > state.req.inst.cancelTick) return;
      const op = state.req.graph.ops.get(step.op);
      scheduleAt(step.start, () => runOp(state, op, step), `op-start:${state.id}:${step.op}`, 0);
      state.pc++;
    }
  }

  function runOp(state, op, step) {
    const { req, rt } = state;
    // 1) 同步读登记
    for (const tId of op.inputs) {
      rt.addRead(state, tId, step.start, step.finish, 'sync-input', op);
    }
    for (const tId of op.inplace) {
      rt.addRead(state, tId, step.start, step.finish, 'inplace-read', op);
    }
    // 2) 输出/原地写：先做覆盖检测，再落写
    for (const tId of op.inplace) {
      rt.checkWriteHazard(state, tId, step.finish, op, 'inplace-write');
    }
    for (const outId of op.outputs) {
      if (mode === 'naive') rt.naiveAcquire(state, outId, step.start);
      else rt.safeAcquire(state, outId, step.start);
      rt.checkWriteHazard(state, outId, step.start, op, 'produce');
      rt.commitWrite(state, outId, step.start, op);
    }
    for (const tId of op.inplace) {
      rt.advanceGeneration(state, tId, step.finish, op);
    }
    // 3) 算子结束：异步租约与出逃读者
    scheduleAt(step.finish, () => {
      // 朴素模式：算子返回即释放它碰过的根槽（事故根源——此时租约/出逃读者仍在飞行）
      if (mode === 'naive') {
        const touched = new Set([...op.outputs, ...op.inputs, ...op.inplace]);
        for (const tId of touched) {
          rt.naiveRelease(state, state.req.graph.resolveRange(tId).root, step.finish);
        }
      }
      for (const lease of op.asyncConsumes) {
        const until = lease.untilEvent === 'read_done'
          ? (state.req.inst.readDone?.[lease.tensor] ?? INF)
          : step.finish + (lease.duration ?? 0);
        rt.addRead(state, lease.tensor, step.finish, until, 'async-lease', op);
        trackLease(state, lease.tensor, until, op, 'async-lease');
        events.push({ tick: step.finish, kind: 'async_lease', instance: state.id,
          tensor: lease.tensor, op: op.id, until: until === INF ? null : until });
      }
      for (const eId of op.emit) {
        const persistent = op.persistent || req.graph.tensors.get(eId).escapes;
        const until = persistent ? (state.req.inst.releases?.[eId] ?? INF) : step.finish;
        rt.addRead(state, eId, step.finish, until, persistent ? 'escape-persistent' : 'escape', op);
        if (persistent) trackLease(state, eId, until, op, 'escape-persistent');
        events.push({ tick: step.finish, kind: persistent ? 'emit_persistent' : 'emit',
          instance: state.id, tensor: eId, op: op.id, until: until === INF ? null : until });
      }
      if (step === state.liveness.timeline.filter(t => !t.cancelled).at(-1)) {
        state.finished = true;
        events.push({ tick: step.finish, kind: 'request_finish', instance: state.id,
          cancelled: state.cancelled });
      }    }, `op-finish:${state.id}:${op.id}`, 0);
  }

  function trackLease(state, tensor, until, op, kind) {
    if (!state.activeReads.has(tensor)) state.activeReads.set(tensor, []);
    state.activeReads.get(tensor).push({ kind, until, op: op.id });
  }

  function collectLeaseDescriptors(state) {
    const out = [];
    for (const [tensor, reads] of state.activeReads) {
      for (const r of reads) out.push({ tensor, kind: r.kind, op: r.op, until: r.until === INF ? null : r.until });
    }
    return out;
  }

  // 事件循环
  while (queue.length) {
    orderJobs();
    const job = queue.shift();
    currentTick = job.tick;
    job.fn();
  }

  for (const rt of devices.values()) rt.finalCheck();

  return {
    mode,
    events,
    hazards,
    slots: [...devices.values()].map(rt => rt.exportState()),
    trajectory: buildTrajectory(perInstance, runtime, events, hazards),
    passed: hazards.length === 0,
  };
}

/* ------------------------------- 设备运行时 ------------------------------- */

class DeviceRuntime {
  constructor(device, mode, hazards, events) {
    this.device = device;
    this.mode = mode;
    this.hazards = hazards;
    this.events = events;
    /** slotId -> {base,size,holders:Map(instance->Map(root->rec)), freeAt:number|null} */
    this.slotById = new Map();
    this.highWater = 0;
    this.nextSlot = 0;
    this.stagingSeq = 0;
  }

  importPlan(slots) {
    for (const s of slots) {
      this.slotById.set(s.slotId, {
        base: s.base, size: s.bytes,
        holders: new Map(),
        freeAt: null,
        plan: s,
      });
      this.highWater = Math.max(this.highWater, s.base + s.bytes);
    }
  }

  safeAcquire(state, root, tick) {
    const assigned = this.assignments?.[state.id]?.roots?.[root];
    if (assigned) {
      state.slotOf.set(root, { slotId: assigned.slotId, base: assigned.base });
      this._emitAcquire(state, root, assigned.slotId, tick);
      return;
    }
    // 计划外（理论上不会发生）：保守开新槽
    this._newSlot(state, root, tick);
  }

  _emitAcquire(state, root, slotId, tick) {
    this.events.push({ tick, kind: 'acquire', instance: state.id, root, slot: slotId,
      device: this.device.id });
  }

  /** 在独立暂存区开一个槽（不推高主池水位、不参与主池容量判定） */
  openStagingSlot(bytes, instance, root) {
    const size = alignUp(bytes, this.device.align);
    // 暂存槽使用 1000 起的独立 id 空间，避免与主池槽位号冲突
    const slotId = 1000 + (this.stagingSeq++);
    // 暂存槽放在设备地址空间之外的虚拟基址，避免与主池混淆
    const base = -(slotId + 1) * size;
    this.slotById.set(slotId, { base, size, holders: new Map(), freeAt: null, staging: true });
    return slotId;
  }

  /** 把某 (实例,根) 在换出时刻仍未结束的读者，从主槽迁移到暂存槽 */
  migrateInFlightReads(instanceId, root, fromSlotId, toSlotId, atTick) {
    const from = this.slotById.get(fromSlotId);
    const to = this.slotById.get(toSlotId);
    if (!from || !to) return;
    const srcByRoot = from.holders.get(instanceId);
    const rec = srcByRoot?.get(root);
    if (!rec) return;
    if (!to.holders.has(instanceId)) to.holders.set(instanceId, new Map());
    const dstByRoot = to.holders.get(instanceId);
    if (!dstByRoot.has(root)) dstByRoot.set(root, { gen: rec.gen, writes: [], reads: [] });
    const dst = dstByRoot.get(root);
    const staying = [];
    for (const r of rec.reads) {
      if (r.from <= atTick && atTick < r.to) {
        dst.reads.push({ ...r, staging: true, migratedAt: atTick });
      } else {
        staying.push(r);
      }
    }
    rec.reads = staying;
  }

  /**
   * 朴素分配：只看算子返回时间。每个槽在“产生它的算子结束”那一刻即标记 freeAt，
   * 之后任何新请求都可立即拿走——完全不检查 async lease 与未 release 的出逃读者。
   */
  naiveAcquire(state, root, tick) {
    const graph = state.req.graph;
    const size = alignUp(graph.tensors.get(root).bytes, this.device.align);
    for (const [slotId, slot] of this.slotById) {
      if (slot.freeAt !== null && slot.freeAt <= tick && slot.size >= size) {
        // 复用前先检测：槽内是否仍有在飞读者（朴素策略无视它，正是事故）
        this._detectReuseHazard(state, root, slotId, tick);
        // 不清空 holders：受害实例的在飞读者必须保留下来，覆盖时才能报出 hazard
        slot.freeAt = null;
        state.slotOf.set(root, { slotId, base: slot.base });
        this.events.push({ tick, kind: 'naive_reuse', instance: state.id, root, slot: slotId,
          device: this.device.id,
          detail: `按算子返回时间复用槽位 ${slotId}，无视在飞读取` });
        return;
      }
    }
    this._newSlot(state, root, tick);
  }

  _detectReuseHazard(state, root, slotId, tick) {
    const slot = this.slotById.get(slotId);
    for (const [instanceId, byRoot] of slot.holders) {
      for (const [holderRoot, rec] of byRoot) {
        for (const r of rec.reads) {
          if (r.from <= tick && tick < r.to) {
            this.hazards.push({
              kind: 'read-after-overwrite',
              tick, instance: state.id,
              writing: { tensor: root, op: '@naive-reuse', kind: 'reuse' },
              victim: { instance: instanceId, tensor: r.tensor, reader: r.op, readKind: r.kind,
                until: r.to === INF ? null : r.to },
              slot: slotId,
              detail: `${instanceId} 对 ${r.tensor} 的 ${r.kind} 读取持续到 ` +
                `${r.to === INF ? '外部事件' : 'tick ' + r.to}，${state.id} 在 tick ${tick} 朴素复用同一槽位 ${slotId}`,
            });
          }
        }
      }
    }
  }

  /** 朴素模式的“释放”：算子返回即认为可复用（事故根源） */
  naiveRelease(state, root, tick) {
    const placed = state.slotOf.get(root);
    if (!placed) return;
    const slot = this.slotById.get(placed.slotId);
    slot.freeAt = tick;
  }

  _newSlot(state, root, tick) {
    const graph = state.req.graph;
    const size = alignUp(graph.tensors.get(root).bytes, this.device.align);
    // 先在既有槽位间找对齐空洞，避免把“可复用空槽”误算成容量溢出
    const sorted = [...this.slotById.values()].sort((a, b) => a.base - b.base);
    let cursor = 0;
    for (const slot of sorted) {
      const cand = alignUp(cursor, this.device.align);
      if (cand + size <= slot.base) {
        const slotId = this.nextSlot++;
        this.slotById.set(slotId, { base: cand, size, holders: new Map(), freeAt: null });
        state.slotOf.set(root, { slotId, base: cand });
        return;
      }
      cursor = slot.base + slot.size;
    }
    const base = alignUp(this.highWater, this.device.align);
    if (base + size > this.device.bytes) {
      this.hazards.push({
        kind: 'capacity-overflow', tick, instance: state.id, root,
        detail: `需要 ${size} 字节，设备上限 ${this.device.bytes}，已对齐水位 ${base}`,
      });
    }
    const slotId = this.nextSlot++;
    this.slotById.set(slotId, { base, size, holders: new Map(), freeAt: null });
    this.highWater = base + size;
    state.slotOf.set(root, { slotId, base });
    this._emitAcquire(state, root, slotId, tick);
  }

  _holder(state, root, ensure = true) {
    const placed = state.slotOf.get(root);
    if (!placed) return null;
    const slot = this.slotById.get(placed.slotId);
    if (!slot.holders.has(state.id)) slot.holders.set(state.id, new Map());
    const byRoot = slot.holders.get(state.id);
    if (!byRoot.has(root) && ensure) byRoot.set(root, { gen: 0, writes: [], reads: [] });
    return { slot: placed.slotId, rec: byRoot.get(root) };
  }

  /** 若该 (实例,根) 已被换出，返回其暂存槽；否则 null */
  _redirectSlot(state, root) {
    if (typeof swapRedirect === 'undefined') return null;
    const r = swapRedirect.get(`${state.id}::${root}`);
    return r ? r.slotId : null;
  }

  addRead(state, tensor, from, to, kind, op) {
    const { root } = state.req.graph.resolveRange(tensor);
    // 换出改道：换出时刻之后的在飞读取落到暂存槽，不与主池复用冲突
    const staging = this._redirectSlot(state, root);
    if (staging !== null) {
      const slot = this.slotById.get(staging);
      if (!slot.holders.has(state.id)) slot.holders.set(state.id, new Map());
      const byRoot = slot.holders.get(state.id);
      if (!byRoot.has(root)) byRoot.set(root, { gen: 0, writes: [], reads: [] });
      byRoot.get(root).reads.push({ tensor, from, to, kind, op: op.id, staging: true });
      return;
    }
    const h = this._holder(state, root);
    if (!h) {
      // 视图读取发生在输出获取前（如图输入）：补一个槽
      if (this.mode === 'naive') this.naiveAcquire(state, root, from);
      else this.safeAcquire(state, root, from);
      return this.addRead(state, tensor, from, to, kind, op);
    }
    h.rec.reads.push({ tensor, from, to, kind, op: op.id });
  }

  releaseRead(instanceId, tensor, tick) {
    for (const slot of this.slotById.values()) {
      const byRoot = slot.holders.get(instanceId);
      if (!byRoot) continue;
      for (const rec of byRoot.values()) {
        rec.reads = rec.reads.filter(r => !(r.tensor === tensor && r.to === INF));
        for (const r of rec.reads) if (r.to > tick) r.to = tick;
      }
    }
  }

  checkWriteHazard(state, tensor, tick, op, writeKind) {
    const { root } = state.req.graph.resolveRange(tensor);
    const placed = state.slotOf.get(root);
    if (!placed) return;
    const slot = this.slotById.get(placed.slotId);
    // 检查槽位内所有实例/根的活跃读者（半开：to===tick 不算冲突）
    for (const [instanceId, byRoot] of slot.holders) {
      for (const [holderRoot, rec] of byRoot) {
        for (const r of rec.reads) {
          if (r.from <= tick && tick < r.to) {
            this.hazards.push({
              kind: 'read-after-overwrite',
              tick, instance: state.id, writing: { tensor, op: op.id, kind: writeKind },
              victim: { instance: instanceId, tensor: r.tensor, reader: r.op, readKind: r.kind, until: r.to === INF ? null : r.to },
              slot: placed.slotId,
              detail: `${instanceId} 对 ${r.tensor} 的 ${r.kind} 读取持续到 ${r.to === INF ? '外部事件' : 'tick ' + r.to}，` +
                `${state.id} 在 tick ${tick} 经 ${op.id} 覆盖同一槽位 ${placed.slotId}`,
            });
          }
        }
      }
    }
  }

  commitWrite(state, tensor, tick, op) {
    const { root } = state.req.graph.resolveRange(tensor);
    const h = this._holder(state, root);
    h.rec.writes.push({ tensor, tick, op: op.id });
  }

  advanceGeneration(state, tensor, tick, op) {
    const { root } = state.req.graph.resolveRange(tensor);
    const h = this._holder(state, root);
    const oldGen = h.rec.gen;
    // 同代旧读者必须已结束
    for (const r of h.rec.reads) {
      if (r.from <= tick && tick < r.to) {
        this.hazards.push({
          kind: 'generation-overlap', tick, instance: state.id, root,
          detail: `原地更新 ${op.id} 在旧代 g${oldGen} 仍被 ${r.op}(${r.kind}) 读取时推进新一代`,
        });
      }
    }
    h.rec.gen += 1;
  }

  finalCheck() {
    if (this.highWater > this.device.bytes &&
        !this.hazards.some(h => h.kind === 'capacity-overflow')) {
      this.hazards.push({
        kind: 'capacity-overflow', tick: null,
        detail: `峰值保留 ${this.highWater} 超过设备 ${this.device.bytes}`,
      });
    }
  }

  exportState() {
    return {
      device: this.device.id,
      highWater: this.highWater,
      slots: [...this.slotById.entries()].map(([slotId, s]) => ({
        slotId, base: s.base, bytes: s.size,
        holders: [...s.holders.entries()].map(([inst, byRoot]) => ({
          instance: inst,
          roots: [...byRoot.entries()].map(([root, rec]) => ({
            root, generation: rec.gen,
            activeReads: rec.reads.filter(r => r.to === INF || r.to > 0).length,
          })),
        })),
      })),
    };
  }
}

/* -------------------------------- 轨迹输出 -------------------------------- */

function buildTrajectory(perInstance, runtime, events, hazards) {
  return {
    schema: 'tensor-arena-trajectory/1',
    completedAt: events.reduce((m, e) => Math.max(m, e.tick ?? 0), 0),
    requests: [...perInstance.values()].map(({ req }) => ({
      id: req.inst.id,
      graphId: req.graph.id,
      arrivalTick: req.inst.arrivalTick ?? 0,
      cancelTick: req.inst.cancelTick ?? null,
      choiceOf: req.inst.choiceOf ?? {},
      readDone: req.inst.readDone ?? {},
      releases: req.inst.releases ?? {},
    })),
    events,
    hazards: hazards.map(h => ({ ...h })),
  };
}
