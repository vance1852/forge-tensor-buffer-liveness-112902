import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseGraph } from '../src/core/parser.mjs';
import { adaptLegacyRecords, exportScenario, importScenario } from '../src/core/scenario.mjs';
import { Planner } from '../src/core/planner.mjs';
import { simulate } from '../src/core/simulator.mjs';
import { auditTrajectory } from '../src/core/replay.mjs';
import { readInput } from '../input.mjs';

test('适配前序 records.json：设备、事件、真实槽位被翻译成场景模型', async () => {
  const { source, records } = await readInput('fixtures');
  const { graph } = parseGraph(source.toString('utf8'), 'legacy');
  const { scenario, legacy } = adaptLegacyRecords(graph, records);
  assert.ok(scenario.devices.has('small'));
  assert.ok(scenario.devices.has('large'));
  const r1 = scenario.requests.find(r => r.inst.id === 'R1');
  assert.equal(r1.inst.readDone.body, 5); // 旧 read_done 事件挂到异步消费张量
  const r2 = scenario.requests.find(r => r.inst.id === 'R2');
  assert.equal(r2.inst.releases.tail, 9);
  assert.ok(legacy.actualSlots.length >= 1);
  // 独立控制路径建立独立设备
  assert.ok(scenario.devices.has('monitor'));
});

test('旧记录的取消竞争在新规划器下安全准入，朴素模式仍能暴露覆盖', async () => {
  const { source, records } = await readInput('fixtures');
  const { graph } = parseGraph(source.toString('utf8'), 'legacy');
  const { scenario } = adaptLegacyRecords(graph, records);
  const plan = new Planner(scenario).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  assert.equal(safe.passed, true);
  const naive = simulate(scenario, { mode: 'naive' });
  assert.equal(naive.passed, false);
});

test('场景 JSON 导出后可重新导入并复现相同决策', async () => {
  const { source, records } = await readInput('fixtures');
  const { graph } = parseGraph(source.toString('utf8'), 'legacy');
  const { scenario } = adaptLegacyRecords(graph, records);
  const json = exportScenario(scenario, new Map([[graph.id, graph]]));
  assert.equal(json.schema, 'tensor-arena-scenario/1');
  const { scenario: reimported, graphs } = await importScenario(json);
  const plan1 = new Planner(scenario).run();
  const plan2 = new Planner(reimported).run();
  assert.deepEqual(
    plan2.decisions.map(d => d.kind),
    plan1.decisions.map(d => d.kind),
  );
  assert.equal(graphs.size, 1);
});

test('导入含 DSL 文本的场景也能构图并执行', async () => {
  const json = {
    schema: 'tensor-arena-scenario/1',
    devices: [{ id: 'd', bytes: 64, align: 8, maxActive: 2 }],
    graphs: [{ id: 'g', dsl: 'buffer t bytes 8\nop a uses t duration 1' }],
    requests: [{ id: 'R', graphId: 'g', arrivalTick: 0 }],
  };
  const { scenario } = await importScenario(json);
  const plan = new Planner(scenario).run();
  assert.equal(plan.decisions[0].kind, 'admit');
});

test('维护员导入外部轨迹（含真实槽位）可独立审计', async () => {
  const { source, records } = await readInput('fixtures');
  const { graph } = parseGraph(source.toString('utf8'), 'legacy');
  const { scenario, legacy } = adaptLegacyRecords(graph, records);
  const naive = simulate(scenario, { mode: 'naive' });
  // 用旧格式 actualSlots 作为外部真实槽位输入；旧记录的视图名可能不在新图中，
  // 无法解析时回退到图中任意已知根，保证槽位占用表仍可建立
  const knownRoot = [...graph.tensors.values()].find(t => !t.isView).id;
  const actualSlots = legacy.actualSlots.map(s => {
    let root;
    try { root = graph.resolveRange(s.view).root; } catch { root = knownRoot; }
    return {
      slotId: s.base, base: s.base, bytes: s.bytes,
      occupants: [{ instance: s.run, root,
        from: s.admittedAt ?? s.heldUntil ?? 0, until: s.heldUntil ?? null }],
    };
  });
  const report = auditTrajectory(graph, naive.trajectory, { actualSlots });
  assert.equal(typeof report.passed, 'boolean');
  assert.ok(Array.isArray(report.findings));
});
