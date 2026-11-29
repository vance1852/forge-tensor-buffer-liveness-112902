/**
 * 活跃性分析。
 *
 * 核心原则：一个存储（根张量）在每个生成代（generation）上的活跃区间，
 * 从“产生它的写”开始，到“最后一个实际读者”结束为止——异步消费与出逃视图
 * 会把区间拉长到 read_done / release，而不是算子返回时刻。
 *
 * 区间均为半开 [start, end)，end=Infinity 表示等待外部事件（read_done/release）。
 */

import { Graph } from './ir.mjs';

const INF = Infinity;

function rangeKey(instance, root, gen) {
  return `${instance}::${root}#g${gen}`;
}

/**
 * 对单个请求实例做活跃性分析。
 *
 * @param {Graph} graph
 * @param {object} inst
 *   @param {string}   inst.id           实例 id
 *   @param {number}   inst.arrivalTick  到达 tick（全局刻度）
 *   @param {object}   [inst.choiceOf]   分支选择 {conditionOrForkId: choiceLabel}
 *   @param {number}   [inst.cancelTick] 停发通知 tick（停止提交后续算子）
 *   @param {Object<string, number>} [inst.readDone] {tensorId: tick} 异步读取结束
 *   @param {Object<string, number>} [inst.releases] {tensorId: tick} 持久输出释放
 * @returns {object} LivenessResult
 */
export function analyzeLiveness(graph, inst) {
  const errors = graph.validate();
  if (errors.length) throw new Error(`图不合法: ${errors.join('; ')}`);

  const shift = inst.arrivalTick ?? 0;
  const cancelTick = inst.cancelTick ?? null;
  const readDone = inst.readDone ?? {};
  const releases = inst.releases ?? {};
  const choiceOf = inst.choiceOf ?? {};

  /** gen[root] 下一个待分配代号；generation[root][tensorOrGen] */
  const nextGen = new Map();
  const allocGen = root => {
    const g = nextGen.get(root) ?? 0;
    nextGen.set(root, g + 1);
    return g;
  };

  /** 每条读者/写者记录 */
  const records = [];
  /** rangeKey -> 区间累积 */
  const ranges = new Map();
  /** 每个根当前可见代（inplace 推进） */
  const visibleGen = new Map();
  /** 出逃张量（存活到外部事件） */
  const escaping = [];

  const ensureRange = (root, gen, reason) => {
    const key = rangeKey(inst.id, root, gen);
    if (!ranges.has(key)) {
      ranges.set(key, {
        key, instance: inst.id, root, generation: gen,
        start: INF, end: -INF, reasons: [], writes: [], reads: [],
      });
    }
    const r = ranges.get(key);
    r.reasons.push(reason);
    return r;
  };

  const noteWrite = (tensorId, gen, tick, opId, kind) => {
    const { root } = graph.resolveRange(tensorId);
    const r = ensureRange(root, gen, { op: opId, kind, tensor: tensorId, at: tick });
    r.start = Math.min(r.start, tick);
    r.end = Math.max(r.end, tick);
    r.writes.push({ tensor: tensorId, op: opId, at: tick, kind });
  };
  const noteRead = (tensorId, gen, startTick, endTick, opId, kind, extra = {}) => {
    const { root } = graph.resolveRange(tensorId);
    const r = ensureRange(root, gen, { op: opId, kind, tensor: tensorId, at: startTick, ...extra });
    r.start = Math.min(r.start, startTick);
    r.end = Math.max(r.end, endTick);
    r.reads.push({ tensor: tensorId, op: opId, from: startTick, to: endTick, kind, ...extra });
  };

  // 1) 按分支选择线性化，计算每个 op 的开始/结束 tick，应用取消停发。
  //    取消回执只停发“之后”的新算子：起点严格晚于 cancelTick 的才丢弃，
  //    起点恰在取消时刻（已在提交/在飞）的算子仍执行，其异步读取继续。
  const seq = graph.linearize(choiceOf);
  const timeline = [];
  let cursor = shift;
  for (const op of seq) {
    const start = cursor;
    const finish = start + op.duration;
    const cancelled = cancelTick !== null && start > cancelTick;
    timeline.push({ op, start, finish, cancelled });
    if (!cancelled) cursor = finish;
  }
  const executed = timeline.filter(t => !t.cancelled);
  const droppedOps = timeline.filter(t => t.cancelled).map(t => t.op.id);

  // 2) 初始化：所有根张量预存在第 0 代。
  //    buffer 声明即意味着存储在请求到达时实体化，登记 materialize 写痕使其进入活跃区间；
  //    input 张量同理（实体化来自图外注入）。
  for (const t of graph.tensors.values()) {
    if (!t.isView) {
      const g = allocGen(t.id);
      visibleGen.set(t.id, g);
      noteWrite(t.id, g, shift, graph.inputs.includes(t.id) ? '@input' : '@materialize',
        graph.inputs.includes(t.id) ? 'input' : 'materialize');
    }
  }

  // 3) 遍历执行的 op，登记读写
  for (const { op, start, finish } of executed) {
    // 同步读：整个执行窗口 [start, finish)
    for (const inId of op.inputs) {
      const { root } = graph.resolveRange(inId);
      noteRead(inId, visibleGen.get(root), start, finish, op.id, 'sync-input');
    }
    // 原地更新：读旧代窗口，写新代于 finish
    for (const tId of op.inplace) {
      const { root } = graph.resolveRange(tId);
      const oldGen = visibleGen.get(root);
      noteRead(tId, oldGen, start, finish, op.id, 'inplace-read');
      const newGen = allocGen(root);
      noteWrite(tId, newGen, finish, op.id, 'inplace-write');
      visibleGen.set(root, newGen);
    }
    // 新存储输出：写于 start，落在该根当前可见代（预存根的 gen0；新根才开新代）
    for (const outId of op.outputs) {
      const { root } = graph.resolveRange(outId);
      let gen = visibleGen.get(root);
      if (gen === undefined) {
        gen = allocGen(root);
        visibleGen.set(root, gen);
      }
      noteWrite(outId, gen, start, op.id, 'produce');
    }
    // 异步消费：lease 从 finish 起，直到 read_done 或固定时长
    for (const lease of op.asyncConsumes) {
      const { root } = graph.resolveRange(lease.tensor);
      const gen = visibleGen.get(root);
      let endTick;
      if (lease.untilEvent === 'read_done') {
        if (readDone[lease.tensor] === undefined) {
          endTick = INF; // 尚未回执：保持活跃
        } else endTick = readDone[lease.tensor];
      } else {
        endTick = finish + (lease.duration ?? 0);
      }
      noteRead(lease.tensor, gen, finish, endTick, op.id, 'async-lease', {
        untilEvent: lease.untilEvent ?? null,
      });
    }
    // 出逃 / 持久输出：存活到 release（或无限）
    for (const eId of op.emit) {
      const { root } = graph.resolveRange(eId);
      const gen = visibleGen.get(root);
      const t = graph.tensors.get(eId);
      const endTick = op.persistent || t.escapes ? (releases[eId] ?? INF) : finish;
      noteRead(eId, gen, finish, endTick, op.id, op.persistent ? 'escape-persistent' : 'escape', {
        persistent: op.persistent || t.escapes,
      });
      escaping.push({
        tensor: eId, root, generation: gen, op: op.id,
        persistent: op.persistent || t.escapes,
        relocatable: t.relocatable,
        releasedAt: releases[eId] ?? null,
        startTick: finish, endTick,
      });
    }
  }

  // 4) 整理区间。只保留真正实体化并被使用的根：
  //    过滤掉“仅有 materialize 写痕、无任何读者且未开放”的空壳——
  //    典型如互斥分支中未被选中那一臂里声明、本路径从未实体化的局部缓冲。
  const isShell = r => r.reads.length === 0 &&
    r.writes.every(w => w.kind === 'materialize') &&
    r.end !== INF;
  const liveRanges = [...ranges.values()]
    .filter(r => r.end >= r.start && r.writes.length > 0 && !isShell(r))
    .map(r => ({
      ...r,
      open: r.end === INF,
      reasonSummary: summarizeReasons(graph, r),
    }))
    .sort((a, b) => a.start - b.start || a.root.localeCompare(b.root));

  const peak = computePeak(graph, liveRanges);

  // 5) 静态不相交的分支对（同实例，不同臂内定义的存储）
  const disjointPairs = computeDisjointPairs(graph);

  return {
    instance: inst.id,
    graphId: graph.id,
    shift,
    timeline: timeline.map(t => ({
      op: t.op.id, start: t.start, finish: t.finish, cancelled: t.cancelled, scope: t.op.scope,
    })),
    droppedOps,
    liveRanges,
    escaping,
    disjointPairs,
    peak,
  };
}

function summarizeReasons(graph, range) {
  // 找出让该区间“仍然活着”的决定性消费者：取结束位置最大的读者
  const readers = range.reads.filter(r => r.kind !== 'input');
  if (!readers.length) {
    return { holder: range.writes.at(-1)?.kind ?? 'write', detail: '仅被写入，尚无消费者' };
  }
  const last = [...readers].sort((a, b) => b.to - a.to)[0];
  const map = {
    'sync-input': `同步消费者 ${last.op}`,
    'inplace-read': `原地更新 ${last.op} 读取旧代`,
    'async-lease': last.to === INF
      ? `异步消费者 ${last.op} 尚未发出 read_done（${last.tensor}）`
      : `异步消费者 ${last.op} 持有到 tick ${last.to}（${last.tensor}）`,
    escape: `出逃视图 ${last.tensor}（由 ${last.op} 发出）`,
    'escape-persistent': last.to === INF
      ? `持久输出 ${last.tensor} 等待 release`
      : `持久输出 ${last.tensor} 持有到 release@${last.to}`,
  };
  return { holder: last.kind, detail: map[last.kind] ?? last.kind, lastReader: last };
}

/**
 * 任意全局 tick 下，哪些区间仍活跃，以及为什么。
 */
export function explainAt(result, tick) {
  return result.liveRanges
    .filter(r => r.start <= tick && tick < r.end)
    .map(r => ({
      key: r.key, root: r.root, generation: r.generation,
      reason: r.reasonSummary.detail,
      readers: r.reads.filter(rd => rd.from <= tick && tick < rd.to)
        .map(rd => ({ op: rd.op, kind: rd.kind, tensor: rd.tensor, to: rd.to })),
    }));
}

/**
 * 最早可释放 tick：某根的当前开放区间，要等到哪个事件之后才能复用。
 * 返回 null 表示没有开放区间；Infinity 表示缺少外部回执、无法静态确定。
 */
export function earliestReleasable(result, root) {
  const open = result.liveRanges.filter(r => r.root === root && r.open);
  if (!open.length) return null;
  let acc = -INF;
  for (const r of open) {
    for (const rd of r.reads) {
      if (rd.to === INF) return INF;
      acc = Math.max(acc, rd.to);
    }
  }
  return acc === -INF ? INF : acc;
}

/** 峰值同时活跃字节（同一根不同代按区间并集计，不重复累加） */
function computePeak(graph, ranges) {
  const events = [];
  for (const r of ranges) {
    if (r.start === INF) continue;
    events.push({ tick: r.start, root: r.root, gen: r.generation, d: 1 });
    if (r.end !== INF) events.push({ tick: r.end, root: r.root, gen: r.generation, d: -1 });
  }
  events.sort((a, b) => a.tick - b.tick || a.d - b.d);
  const active = new Map(); // root -> Set(gen)
  let peakBytes = 0;
  let peakTick = null;
  for (const e of events) {
    if (!active.has(e.root)) active.set(e.root, new Set());
    const gens = active.get(e.root);
    if (e.d === 1) gens.add(e.gen); else gens.delete(e.gen);
    let bytes = 0;
    for (const [root, gs] of active) {
      if (gs.size) bytes += graph.tensors.get(root).bytes;
    }
    if (bytes > peakBytes) { peakBytes = bytes; peakTick = e.tick; }
  }
  return { bytes: peakBytes, tick: peakTick };
}

/**
 * 静态不相交：定义在互斥分支不同臂里的根张量，运行时最多只有一侧实体化，
 * 因而允许在内存计划中共用槽位（即使时序区间表面重叠）。
 */
export function computeDisjointPairs(graph) {
  const arms = new Map(); // forkId -> {then: Set(root), else: Set(root)}
  for (const b of graph.branches.values()) {
    arms.set(b.id, { then: new Set(), else: new Set() });
  }
  const collect = (opIds, set) => {
    for (const opId of opIds) {
      const op = graph.ops.get(opId);
      for (const out of op.outputs) set.add(graph.resolveRange(out).root);
    }
  };
  for (const b of graph.branches.values()) {
    const slot = arms.get(b.id);
    collect(b.thenArm, slot.then);
    collect(b.elseArm, slot.else);
  }
  const pairs = [];
  for (const [fid, { then, else: els }] of arms) {
    for (const a of then) {
      for (const c of els) {
        pairs.push({ fork: fid, a, b: c, reason: `互斥分支 ${fid} 的两臂，运行时仅一侧实体化` });
      }
    }
  }
  return pairs;
}

/** 两个区间（可能来自不同实例）是否时间重叠 */
export function intervalsOverlap(a, b) {
  return a.start < b.end && b.start < a.end;
}

/** 把分析结果中的开放区间用外部事件补齐（用于规划前注入 read_done/release 计划值） */
export function closeOpenRanges(result, planned = {}) {
  for (const r of result.liveRanges) {
    if (!r.open) continue;
    let end = r.end;
    for (const rd of r.reads) {
      if (rd.to !== INF) continue;
      const key = `${rd.tensor}`;
      if (planned.readDone?.[key] !== undefined) rd.to = planned.readDone[key];
      else if (planned.releases?.[key] !== undefined) rd.to = planned.releases[key];
      end = Math.max(end, rd.to);
    }
    r.end = end;
    r.open = end === INF;
    r.reasonSummary = summarizeReasons({ tensors: new Map() }, r);
  }
  for (const e of result.escaping) {
    if (e.endTick === INF && planned.releases?.[e.tensor] !== undefined) {
      e.endTick = planned.releases[e.tensor];
      e.releasedAt = e.endTick;
    }
  }
  return result;
}

/** 可 JSON 序列化（Infinity -> null） */
export function livenessToJSON(result) {
  return JSON.stringify(result, (_k, v) => (v === Infinity ? null : v), 2);
}
