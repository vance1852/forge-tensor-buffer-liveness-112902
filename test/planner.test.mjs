import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGraph } from '../src/core/parser.mjs';
import { Scenario, Planner } from '../src/core/planner.mjs';

function build(devices, requests, dsl, opts = {}) {
  const graph = parseGraph(dsl, 'g').graph;
  const scenario = new Scenario();
  for (const d of devices) scenario.addDevice(d);
  for (const r of requests) scenario.addRequest(graph, r.inst, r.opts ?? {});
  return { graph, scenario, plan: new Planner(scenario, opts).run() };
}

test('有界租约阻塞时，wait 策略给出推迟 tick 与阻塞者', () => {
  const dsl = `
    buffer big bytes 40
    buffer mid bytes 24
    op fill uses big writes mid bytes 24 async consume mid for 6 duration 2
    op drain uses mid duration 1
    schedule maxActive 2
  `;
  const { plan } = build(
    [{ id: 'd', bytes: 72, align: 8, maxActive: 2 }],
    [{ inst: { id: 'T1', arrivalTick: 0 } }, { inst: { id: 'T2', arrivalTick: 3 } }],
    dsl, { policyOrder: ['wait', 'swap', 'reject'] },
  );
  const t2 = plan.decisions.find(d => d.request === 'T2');
  assert.equal(t2.kind, 'wait');
  assert.ok(t2.cost.delayedTicks > 0);
  assert.ok(t2.cost.blockers.length > 0);
});

test('swap 策略把可搬移临时区换出，零等待且记录暂存代价', () => {
  const dsl = `
    buffer big bytes 40
    buffer mid bytes 24
    op fill uses big writes mid bytes 24 async consume mid for 6 duration 2
    op drain uses mid duration 1
    schedule maxActive 2
  `;
  const { plan } = build(
    [{ id: 'd', bytes: 72, align: 8, maxActive: 2 }],
    [{ inst: { id: 'T1', arrivalTick: 0 } }, { inst: { id: 'T2', arrivalTick: 3 } }],
    dsl, { policyOrder: ['swap', 'wait', 'reject'] },
  );
  const t2 = plan.decisions.find(d => d.request === 'T2');
  assert.equal(t2.kind, 'swap');
  assert.equal(t2.cost.delayedTicks, 0);
  assert.ok(t2.cost.swaps.length >= 1);
  assert.ok(t2.cost.stagingBytes > 0);
});

test('无界持久输出不可等待也不可搬移时拒发，独立设备路径继续', () => {
  const dsl = `
    buffer blob bytes 40
    view head = blob[0:16]
    op hold uses blob emits head as persistent duration 1
    schedule maxActive 4
  `;
  const graph = parseGraph(dsl, 'g').graph;
  const scenario = new Scenario();
  scenario.addDevice({ id: 'tiny', bytes: 56, align: 8, maxActive: 4 });
  scenario.addRequest(graph, { id: 'P1', arrivalTick: 0 }, { fragments: [['blob']] });
  scenario.addRequest(graph, { id: 'P2', arrivalTick: 2 }, { fragments: [['blob']] });
  scenario.addDevice({ id: 'mon', bytes: 64, align: 8, maxActive: 4 });
  scenario.addRequest(graph, { id: 'W1', arrivalTick: 1 }, { deviceId: 'mon', independent: true });
  const plan = new Planner(scenario).run();
  assert.equal(plan.decisions.find(d => d.request === 'P2').kind, 'reject');
  assert.notEqual(plan.decisions.find(d => d.request === 'W1').kind, 'reject');
});

test('所有槽位起始按设备 align 对齐，且水位不超容量', () => {
  const dsl = `
    buffer a bytes 10
    buffer b bytes 7
    op x uses a writes b bytes 7 duration 1
  `;
  const { plan } = build(
    [{ id: 'd', bytes: 64, align: 8, maxActive: 2 }],
    [{ inst: { id: 'R', arrivalTick: 0 } }],
    dsl,
  );
  for (const slots of Object.values(plan.slots)) {
    for (const s of slots) {
      assert.equal(s.base % 8, 0, `base ${s.base} 未按 8 对齐`);
    }
  }
  assert.ok(plan.highWater.d <= 64);
});

test('互斥分支不相交的根在时间交叠下也允许共用槽位', () => {
  // 两臂缓冲等大且各自独立，不与共享输入争抢同一偏移；left/right 静态不相交，可同槽
  const dsl = `
    buffer feature bytes 8
    fork arm when mode {
      buffer left bytes 16
      op leftOp writes left bytes 16 uses feature duration 1
      op leftUse uses left duration 1
    } else {
      buffer right bytes 16
      op rightOp writes right bytes 16 uses feature duration 1
      op rightUse uses right duration 1
    }
    choice arm then=left else=right
  `;
  const { plan } = build(
    [{ id: 'd', bytes: 32, align: 8, maxActive: 2 }],
    [
      { inst: { id: 'M1', arrivalTick: 0, choiceOf: { mode: 'left' } } },
      { inst: { id: 'M2', arrivalTick: 1, choiceOf: { mode: 'right' } } },
    ],
    dsl,
  );
  // 互斥两臂的 left（M1 实际走）与 right（M2 实际走）落到同一槽位
  const slotOf = plan.assignments;
  const leftSlot = slotOf.M1.roots.left.slotId;
  const rightSlot = slotOf.M2.roots.right.slotId;
  assert.equal(leftSlot, rightSlot);
});

test('maxActive 满时拒发并说明并发上限原因', () => {
  const dsl = `buffer t bytes 8\nop a uses t duration 1\nschedule maxActive 1`;
  const { plan } = build(
    [{ id: 'd', bytes: 64, align: 8, maxActive: 1 }],
    [
      { inst: { id: 'A', arrivalTick: 0 } },
      { inst: { id: 'B', arrivalTick: 0 } },
    ],
    dsl,
  );
  const b = plan.decisions.find(d => d.request === 'B');
  assert.equal(b.kind, 'reject');
  assert.match(b.reason, /maxActive/);
});
