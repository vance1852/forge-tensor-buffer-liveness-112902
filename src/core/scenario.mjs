/**
 * 场景的 JSON 导入导出，以及对前序 fixtures/records.json 交换格式的适配。
 *
 * 规范场景 JSON：
 * {
 *   "devices": [{"id","bytes","align","maxActive"}],
 *   "requests": [{
 *     "id", "graphId", "arrivalTick", "choiceOf", "cancelTick",
 *     "readDone": {"tensor":tick}, "releases": {"tensor":tick},
 *     "fragments": [["rootA","rootB"]], "independent": false, "deviceId"
 *   }],
 *   "graphs": [Graph.toJSON() 或 {id, dsl: "规程文本"}]
 * }
 */

import { Graph } from './ir.mjs';
import { parseGraph } from './parser.mjs';
import { Scenario } from './planner.mjs';

export function exportScenario(scenario, graphs) {
  const graphIndex = graphs instanceof Map ? graphs : new Map(graphs.map(g => [g.id, g]));
  return {
    schema: 'tensor-arena-scenario/1',
    devices: [...scenario.devices.values()].map(d => ({
      id: d.id, bytes: d.bytes, align: d.align, maxActive: d.maxActive,
    })),
    graphs: [...graphIndex.values()].map(g => g.toJSON()),
    requests: scenario.requests.map(r => ({
      id: r.inst.id,
      graphId: r.graph.id,
      arrivalTick: r.inst.arrivalTick ?? 0,
      choiceOf: r.inst.choiceOf ?? {},
      cancelTick: r.inst.cancelTick ?? null,
      readDone: r.inst.readDone ?? {},
      releases: r.inst.releases ?? {},
      fragments: r.fragments ?? [],
      independent: r.independent ?? false,
      deviceId: r.deviceId,
    })),
  };
}

export async function importScenario(json) {
  const graphs = new Map();
  for (const g of json.graphs ?? []) {
    if (g.dsl) {
      const { graph } = parseGraph(g.dsl, g.id);
      graphs.set(graph.id, graph);
    } else {
      const graph = Graph.fromJSON(g);
      const errs = graph.validate();
      if (errs.length) throw new Error(`导入图 ${g.id} 不合法: ${errs.join('; ')}`);
      graphs.set(graph.id, graph);
    }
  }
  const scenario = new Scenario();
  for (const d of json.devices ?? []) scenario.addDevice(d);
  for (const r of json.requests ?? []) {
    const graph = graphs.get(r.graphId);
    if (!graph) throw new Error(`请求 ${r.id} 引用了缺失的图 ${r.graphId}`);
    scenario.addRequest(graph, {
      id: r.id,
      arrivalTick: r.arrivalTick,
      choiceOf: r.choiceOf ?? {},
      cancelTick: r.cancelTick ?? undefined,
      readDone: r.readDone ?? {},
      releases: r.releases ?? {},
    }, {
      fragments: r.fragments ?? [],
      independent: r.independent ?? false,
      deviceId: r.deviceId,
    });
  }
  return { scenario, graphs };
}

/**
 * 适配前序交换格式 records.json（与 fixtures/program.txt 配套）。
 * 把设备、事件序列、真实槽位记录翻译成新场景模型，并保留原始记录供审计对照。
 */
export function adaptLegacyRecords(graph, records, scheduleMaxActive = 2) {
  const scenario = new Scenario();
  for (const [id, d] of Object.entries(records.devices ?? {})) {
    scenario.addDevice({ id, bytes: d.bytes, align: d.align ?? 8, maxActive: d.maxActive ?? scheduleMaxActive });
  }
  if (!scenario.devices.size) scenario.addDevice({ id: 'default', bytes: 64, align: 8, maxActive: scheduleMaxActive });

  // 事件按 run 归并
  const byRun = new Map();
  const ensure = run => {
    if (!byRun.has(run)) {
      byRun.set(run, { arrivalTick: 0, cancelTick: null, readDone: {}, releases: {}, choiceOf: {} });
    }
    return byRun.get(run);
  };
  for (const ev of records.events ?? []) {
    const row = ensure(ev.run);
    if (ev.event === 'request') row.arrivalTick = ev.at;
    if (ev.event === 'emit') row.arrivalTick = row.arrivalTick || ev.at;
    if (ev.event === 'cancel_notice') row.cancelTick = ev.at;
    if (ev.event === 'read_done') {
      // 旧格式不指明张量；挂到图中第一个 until read_done 的异步消费张量
      const leaseTensor = findLeaseTensor(graph);
      row.readDone[leaseTensor] = ev.at;
    }
    if (ev.event === 'release') {
      const persistent = findPersistentTensor(graph);
      row.releases[persistent] = ev.at;
    }
  }
  // plans 里带分支选择
  for (const plan of records.plans ?? []) {
    const row = ensure(plan.run);
    row.choiceOf = branchChoice(graph, plan.branch);
  }

  const requests = [];
  for (const [run, row] of byRun) {
    const inst = { id: run, ...row };
    scenario.addRequest(graph, inst, { deviceId: scenario.devices.keys().next().value });
    requests.push({ run, row });
  }

  // 独立控制路径（旧格式 control 段）
  const control = records.control;
  if (control?.independent) {
    scenario.addDevice({
      id: control.separateDevice ?? 'monitor',
      bytes: Math.max(control.bytes * 4, 32), align: 8, maxActive: 4,
    });
  }

  return {
    scenario,
    legacy: {
      actualSlots: records.actualSlots ?? [],
      plans: records.plans ?? [],
      control: control ?? null,
    },
    requests,
  };
}

function findLeaseTensor(graph) {
  for (const op of graph.ops.values()) {
    const lease = op.asyncConsumes.find(a => a.untilEvent === 'read_done');
    if (lease) return lease.tensor;
  }
  return graph.tensors.keys().next().value;
}

function findPersistentTensor(graph) {
  for (const op of graph.ops.values()) {
    if (op.persistent && op.emit.length) return op.emit[0];
  }
  return findLeaseTensor(graph);
}

function branchChoice(graph, label) {
  for (const b of graph.branches.values()) {
    if (b.thenChoice === label) return { [b.condition]: b.thenChoice };
    if (b.elseChoice === label) return { [b.condition]: b.elseChoice };
  }
  // 无前缀 choice 声明时，按臂序约定 preview/persistent
  const first = graph.branches.values().next().value;
  if (!first) return {};
  if (label === 'preview') return { [first.condition]: 'then' };
  if (label === 'persistent') return { [first.condition]: 'else' };
  return {};
}
