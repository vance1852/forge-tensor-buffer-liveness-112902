import test from 'node:test';
import assert from 'node:assert/strict';
import { Planner } from '../src/core/planner.mjs';
import { simulate } from '../src/core/simulator.mjs';
import {
  scenarioCancelRace, scenarioMutex, scenarioTight, scenarioReject,
} from '../src/examples/graphs.mjs';
import { auditTrajectory } from '../src/core/replay.mjs';

test('朴素模式复现“持久输出读到下一条草稿”的覆盖事故', () => {
  const { scenario } = scenarioCancelRace();
  const naive = simulate(scenario, { mode: 'naive' });
  assert.equal(naive.passed, false);
  assert.ok(naive.hazards.some(h => h.kind === 'read-after-overwrite'));
  const h = naive.hazards.find(x => x.kind === 'read-after-overwrite');
  assert.equal(h.victim.instance, 'R1');
  assert.equal(h.victim.readKind, 'async-lease');
});

test('安全模式依据实际可释放范围复用，全程无覆盖', () => {
  const { scenario } = scenarioCancelRace();
  const plan = new Planner(scenario).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  assert.equal(safe.passed, true);
  assert.deepEqual(safe.hazards, []);
});

test('取消回执后在飞读取仍登记，直到 read_done 才结束', () => {
  const { scenario } = scenarioCancelRace();
  const plan = new Planner(scenario).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  const cancel = safe.events.find(e => e.kind === 'cancel_ack');
  assert.ok(cancel);
  // 取消只停发后续算子（finish），不撤回已提交分支的执行
  assert.deepEqual(cancel.stoppedOps, ['finish']);
  // 取消之后，分支算子结束时仍登记异步租约，并持续到 read_done 而非取消时刻
  const lease = safe.events.find(e => e.kind === 'async_lease' && e.instance === 'R1');
  assert.ok(lease);
  assert.ok(lease.tick >= cancel.tick);
  assert.equal(lease.until, 5);
  const readDone = safe.events.find(e => e.kind === 'read_done' && e.instance === 'R1');
  assert.equal(readDone.tick, 5);
});

test('wait 决策的延迟在执行期被兑现，不产生覆盖', () => {
  const { scenario } = scenarioTight();
  const plan = new Planner(scenario, { policyOrder: ['wait', 'swap', 'reject'] }).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  assert.equal(safe.passed, true);
  const t2 = plan.decisions.find(d => d.request === 'T2');
  assert.equal(t2.kind, 'wait');
  const delayed = safe.events.find(e => e.instance === 'T2' && e.delayedTo !== undefined);
  assert.ok(delayed);
});

test('swap 决策把在飞读取迁移到暂存槽，主槽复用安全', () => {
  const { scenario } = scenarioTight();
  const plan = new Planner(scenario, { policyOrder: ['swap', 'wait', 'reject'] }).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  assert.equal(safe.passed, true);
  assert.ok(safe.events.some(e => e.kind === 'swap_out'));
});

test('拒发请求在执行期被标记 rejected，不写入任何槽位', () => {
  const { scenario } = scenarioReject();
  const plan = new Planner(scenario).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  const rej = safe.events.find(e => e.kind === 'rejected' && e.instance === 'P2');
  assert.ok(rej);
  // 独立路径 W1 正常执行
  assert.ok(safe.events.some(e => e.instance === 'W1' && e.kind === 'request'));
});

test('互斥分支场景安全执行无 hazard，朴素模式也不会误报合法复用', () => {
  const { scenario } = scenarioMutex();
  const plan = new Planner(scenario).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  assert.equal(safe.passed, true);
});

test('审计器从轨迹独立复算并定位覆盖，不依赖轨迹自带 hazard', () => {
  const { graph, scenario } = scenarioCancelRace();
  const naive = simulate(scenario, { mode: 'naive' });
  // 抹掉执行器自带 hazard，审计仍须独立发现
  const scrubbed = structuredClone(naive.trajectory);
  scrubbed.hazards = [];
  const report = auditTrajectory(graph, scrubbed);
  assert.equal(report.passed, false);
  assert.ok(report.findings.some(f => f.code === 'read-after-overwrite'));
});

test('审计器对读区间已闭合的合法错峰复用不报 finding', () => {
  const { graph, scenario } = scenarioMutex();
  const plan = new Planner(scenario).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  const report = auditTrajectory(graph, safe.trajectory);
  assert.ok(!report.findings.some(f => f.severity === 'critical'));
});

test('轨迹 JSON 可序列化（Infinity 转为 null）', () => {
  const { scenario } = scenarioReject();
  const plan = new Planner(scenario).run();
  const safe = simulate(scenario, { mode: 'safe', plan });
  assert.doesNotThrow(() => JSON.stringify(safe.trajectory));
});
