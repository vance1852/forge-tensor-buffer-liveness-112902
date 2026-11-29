/**
 * 轨迹导入与审计。
 *
 * 维护员可以导入“另一张图 + 一份完成轨迹”（本地产出或外部系统导出均可），
 * 审计器重建每个时刻的槽位占用与在飞读取，回答三件事：
 *   1. 真实槽位里此刻谁还在用（哪个消费者/出逃视图让范围仍活跃）
 *   2. 哪一处写入可能读到被覆盖的内容（读区间与复用区间的实际交叠）
 *   3. 该复用是否合法——静态互斥分支或读区间已闭合则放行，不误伤合法并发
 */

import { analyzeLiveness, computeDisjointPairs, intervalsOverlap } from './liveness.mjs';

const INF = Infinity;

/**
 * 审计入口。
 * @param {import('./ir.mjs').Graph|Map<string,import('./ir.mjs').Graph>} graphOrMap
 *        单图，或 requestId/Graph 映射（多图轨迹）
 * @param {object} trajectory simulate() 产出或同构 JSON
 * @param {object} [opts]
 * @param {Array<{slotId:number,base:number,bytes:number,occupants:Array}>} [opts.actualSlots]
 *        外部系统记录的真实槽位（缺省时用轨迹事件重建）
 */
export function auditTrajectory(graphOrMap, trajectory, opts = {}) {
  const graphMap = graphOrMap instanceof Map
    ? graphOrMap
    : new Map(trajectory.requests.map(r => [r.id, graphOrMap]));

  const findings = [];
  const timeline = [];
  const livenessById = new Map();

  // 1) 逐请求重算静态活跃性作为“应然”基线
  for (const req of trajectory.requests) {
    const graph = graphMap.get(req.id);
    if (!graph) {
      findings.push({ severity: 'error', code: 'missing-graph', request: req.id,
        message: `轨迹中的请求 ${req.id} 找不到对应图定义` });
      continue;
    }
    const inst = {
      id: req.id,
      arrivalTick: req.arrivalTick,
      cancelTick: req.cancelTick,
      choiceOf: req.choiceOf ?? {},
      readDone: req.readDone ?? {},
      releases: req.releases ?? {},
    };
    livenessById.set(req.id, { graph, result: analyzeLiveness(graph, inst) });
  }

  // 2) 互斥不相交索引（合法性判断依据）
  const disjointPairs = [];
  for (const [id, { graph }] of livenessById) {
    for (const p of computeDisjointPairs(graph)) {
      disjointPairs.push({ request: id, ...p });
    }
  }
  const isDisjoint = (reqA, rootA, reqB, rootB) => {
    if (reqA !== reqB) return false;
    return disjointPairs.some(p => p.request === reqA &&
      ((p.a === rootA && p.b === rootB) || (p.a === rootB && p.b === rootA)));
  };

  // 3) 用事件重建“实然”槽位占用表
  /** slotKey -> {base,bytes,owners:Map(reqId->Map(root-> {writes:[],reads:[]}))} */
  const slotState = new Map();
  const rootSlot = new Map(); // reqId::root -> slotKey
  const slotKeyOf = (device, slotId) => `${device}#${slotId}`;
  const defaultDevice = trajectory.requests?.[0]?.deviceId ?? 'default';

  const ensureSlot = (device, slotId, base, bytes) => {
    const k = slotKeyOf(device, slotId);
    if (!slotState.has(k)) slotState.set(k, { base, bytes, owners: new Map() });
    return { k, slot: slotState.get(k) };
  };

  const bindRoot = (device, slotId, reqId, root, base, bytes) => {
    const { k } = ensureSlot(device, slotId, base, bytes);
    const slot = slotState.get(k);
    if (!slot.owners.has(reqId)) slot.owners.set(reqId, new Map());
    if (!slot.owners.get(reqId).has(root)) {
      slot.owners.get(reqId).set(root, { writes: [], reads: [], from: null, until: null });
    }
    rootSlot.set(`${reqId}::${root}`, k);
  };

  // 3a) 外部提供的真实槽位优先
  const actual = opts.actualSlots ?? null;
  if (actual) {
    for (const s of actual) {
      const device = s.device ?? defaultDevice;
      for (const occ of s.occupants ?? []) {
        bindRoot(device, s.slotId, occ.instance, occ.root, s.base, s.bytes);
      }
    }
  }

  // 4) 重放事件：从 acquire/naive_reuse 绑定槽位，维护读者区间，即时检测覆盖
  const openReads = []; // {request,tensor,root,kind,from,to,op}
  let autoSlot = 0;
  const events = [...trajectory.events].sort((a, b) => (a.tick ?? 0) - (b.tick ?? 0));

  for (const rawEv of events) {
    let ev = rawEv;
    const tick = ev.tick ?? 0;
    if (ev.kind === 'async_lease' || ev.kind === 'emit_persistent' || ev.kind === 'emit') {
      const entry = livenessById.get(ev.instance);
      if (!entry) continue;
      const { root } = entry.graph.resolveRange(ev.tensor);
      openReads.push({
        request: ev.instance, tensor: ev.tensor, root,
        kind: ev.kind, op: ev.op, from: tick,
        to: ev.until === null || ev.until === undefined ? INF : ev.until,
      });
    }
    if (ev.kind === 'read_done') {
      for (const r of openReads) {
        if (r.request === ev.instance && r.tensor === ev.tensor && r.to === INF) r.to = tick;
      }
    }
    if (ev.kind === 'release') {
      for (const r of openReads) {
        if (r.request === ev.instance && r.tensor === ev.tensor) r.to = Math.min(r.to, tick);
      }
    }
    if (ev.kind === 'cancel_ack') {
      timeline.push({ tick, request: ev.instance, kind: 'cancel_ack',
        stillActive: openReads.filter(r => r.request === ev.instance && r.to > tick)
          .map(r => ({ tensor: r.tensor, kind: r.kind, until: r.to === INF ? null : r.to })) });
    }
    if (ev.kind === 'naive_reuse' || ev.kind === 'reuse' || ev.kind === 'acquire') {
      const entry = livenessById.get(ev.instance);
      if (entry) {
        const { root } = entry.graph.resolveRange(ev.root);
        const slotId = ev.slot ?? autoSlot++;
        bindRoot(ev.device ?? defaultDevice, slotId, ev.instance, root, 0,
          entry.graph.tensors.get(root).bytes);
        // 用解析后的根覆盖事件字段，保证检测查表一致
        ev = { ...ev, root };
      }
      detectOverwriteAt(tick, ev, openReads, rootSlot, isDisjoint, findings, timeline);
    }
  }

  // 5) 轨迹自带的 hazard 与独立复算交叉验证
  for (const h of trajectory.hazards ?? []) {
    findings.push({
      severity: h.kind === 'capacity-overflow' ? 'warning' : 'critical',
      code: `reported:${h.kind}`,
      tick: h.tick,
      request: h.instance,
      message: h.detail ?? JSON.stringify(h),
      corroborated: findings.some(f => f.tick === h.tick && f.code === h.kind),
    });
  }

  // 6) 静态区间 vs 实际槽位：只在“活跃区间时间交叠”时才判跨请求占用冲突
  crossCheckLiveness(livenessById, rootSlot, slotState, findings);

  return {
    schema: 'audit-report/1',
    requests: trajectory.requests.map(r => r.id),
    findings: findings.sort((a, b) => (a.tick ?? -1) - (b.tick ?? -1)),
    activeAt: tick => whoIsActive(openReads, tick),
    timeline,
    legalConcurrency: describeLegalConcurrency(disjointPairs, openReads),
    passed: !findings.some(f => f.severity === 'critical'),
  };
}

function detectOverwriteAt(tick, ev, openReads, rootSlot, isDisjoint, findings, timeline) {
  const writerReq = ev.instance;
  const writerRoot = ev.root;
  const wSlot = rootSlot.get(`${writerReq}::${writerRoot}`);
  if (!wSlot) return;
  for (const r of openReads) {
    if (!(r.from <= tick && tick < r.to)) continue; // 读区间已闭合，复用合法
    const vSlot = rootSlot.get(`${r.request}::${r.root}`);
    if (vSlot !== wSlot) continue; // 不在同一物理槽，互不影响
    // 同一请求的互斥分支根可合法共用；跨请求不适用豁免
    if (r.request === writerReq && isDisjoint(r.request, r.root, writerReq, writerRoot)) continue;
    findings.push({
      severity: 'critical',
      code: 'read-after-overwrite',
      tick,
      slot: wSlot,
      writer: { request: writerReq, root: writerRoot },
      victim: { request: r.request, tensor: r.tensor, reader: r.op, kind: r.kind,
        until: r.to === INF ? null : r.to },
      message: `tick ${tick} 槽位 ${wSlot} 被 ${writerReq}/${writerRoot} 复用，` +
        `但 ${r.request} 的 ${r.tensor} 仍被 ${r.op}（${r.kind}）读取到 ${r.to === INF ? '外部事件' : 'tick ' + r.to}`,
    });
    timeline.push({ tick, kind: 'hazard', slot: wSlot, victim: r.tensor });
  }
}

function crossCheckLiveness(livenessById, rootSlot, slotState, findings) {
  const seen = new Set();
  // 收集每个 (请求,根) 的静态活跃区间并集
  const staticRanges = new Map(); // reqId::root -> [{start,end}]
  for (const [reqId, { result }] of livenessById) {
    for (const range of result.liveRanges) {
      const key = `${reqId}::${range.root}`;
      if (!staticRanges.has(key)) staticRanges.set(key, []);
      staticRanges.get(key).push({ start: range.start, end: range.end === INF ? INF : range.end });
    }
  }
  // 同槽不同实例：仅当双方静态活跃区间在时间上交叠才是风险
  for (const [slotKey, slot] of slotState) {
    const owners = [...slot.owners.keys()];
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        const [a, b] = [owners[i], owners[j]];
        for (const [ra, listA] of staticRanges) {
          if (!ra.startsWith(`${a}::`)) continue;
          const rootA = ra.slice(a.length + 2);
          if (rootSlot.get(ra) !== slotKey) continue;
          for (const [rb, listB] of staticRanges) {
            if (!rb.startsWith(`${b}::`) || rootSlot.get(rb) !== slotKey) continue;
            const rootB = rb.slice(b.length + 2);
            const overlap = listA.some(x => listB.some(y => x.start < y.end && y.start < x.end));
            if (!overlap) continue;
            const dedup = `${slotKey}:${a}:${rootA}:${b}:${rootB}`;
            if (seen.has(dedup)) continue;
            seen.add(dedup);
            findings.push({
              severity: 'critical',
              code: 'cross-request-slot-share',
              slot: slotKey,
              roots: [rootA, rootB],
              message: `槽位 ${slotKey} 在交叠活跃区间内同时承载 ${a}/${rootA} 与 ${b}/${rootB}，` +
                '跨请求不适用互斥分支豁免，存在草稿覆盖风险',
            });
          }
        }
      }
    }
  }
}

function whoIsActive(openReads, tick) {
  return openReads
    .filter(r => r.from <= tick && tick < r.to)
    .map(r => ({ request: r.request, tensor: r.tensor, kind: r.kind, reader: r.op,
      until: r.to === INF ? null : r.to }));
}

function describeLegalConcurrency(disjointPairs, openReads) {
  return {
    branchDisjoint: disjointPairs.map(p => `${p.request}: ${p.a} <-> ${p.b}（${p.reason}）`),
    nonOverlappingReuse: '读区间闭合（to <= 写入 tick）后的同槽复用视为合法，不产生 finding',
  };
}

/** 把审计报告压成维护员可读的中文摘要 */
export function formatAuditReport(report) {
  const lines = [];
  lines.push(`审计报告 ${report.schema}：请求 [${report.requests.join(', ')}]，结论=${report.passed ? '通过' : '发现覆盖风险'}`);
  for (const f of report.findings) {
    lines.push(`- [${f.severity}] ${f.code}${f.tick !== undefined ? ` @tick${f.tick}` : ''}：${f.message}`);
  }
  if (!report.findings.length) lines.push('- 未发现槽位覆盖；所有复用均发生在读区间闭合或互斥分支之内。');
  lines.push('合法并发依据：');
  for (const x of report.legalConcurrency.branchDisjoint) lines.push(`  · ${x}`);
  lines.push(`  · ${report.legalConcurrency.nonOverlappingReuse}`);
  return lines.join('\n');
}
