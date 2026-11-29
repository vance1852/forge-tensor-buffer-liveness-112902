/**
 * 演示运行器：对四个请求组合分别跑 规划 -> 安全执行 -> 朴素执行对照 -> 审计，
 * 打印中文决策、代价、槽位与覆盖证据。
 */

import { Planner } from '../core/planner.mjs';
import { simulate } from '../core/simulator.mjs';
import { auditTrajectory, formatAuditReport } from '../core/replay.mjs';
import { explainAt, earliestReleasable } from '../core/liveness.mjs';
import {
  scenarioCancelRace, scenarioMutex, scenarioTight,
  scenarioReject, scenarioWithIndependentPath,
} from '../examples/graphs.mjs';

const line = () => console.log('─'.repeat(78));

function header(title) {
  line();
  console.log(title);
  line();
}

function showDecision(d) {
  const tag = { admit: '准入', wait: '等待后准入', swap: '换空间后准入', reject: '拒发' }[d.kind];
  console.log(`▸ ${d.request} @tick${d.arrivalTick} => 【${tag}】`);
  if (d.reason) console.log(`  原因: ${d.reason}`);
  if (d.kind === 'wait') {
    console.log(`  代价: 下一请求推迟 ${d.cost.delayedTicks} tick`);
    for (const b of d.cost.blockers ?? []) {
      console.log(`    阻塞: 槽${b.slot} 被 ${b.holderInstance}/${b.holderRoot} 占用到 tick${b.until}`);
    }
  }
  if (d.kind === 'swap') {
    for (const s of d.cost.swaps) {
      console.log(`  换出: ${s.instance}/${s.root}（${s.bytes}B）出槽${s.slot}，tick${s.backTick} 换回`);
    }
    console.log(`  暂存区占用: ${d.cost.stagingBytes}B`);
  }
  if (d.kind === 'reject') {
    for (const f of d.fragmentResults ?? []) {
      console.log(`  片段 ${f.fragment?.join('+') ?? '整个请求'}: ${f.status === 'rejected' ? '拒发' : '继续'} — ${f.reason}`);
    }
  }
  if (d.plan) {
    for (const [root, slot] of d.plan) {
      console.log(`  分配: ${root} -> 槽${slot.slotId} base=${slot.base} ${slot.reused ? '(复用)' : '(新开)'}`);
    }
  }
  // 活跃性解释：谁让范围仍活着
  const l = d.liveness;
  if (l) {
    for (const r of l.liveRanges.filter(x => x.open)) {
      console.log(`  开放区间 ${r.key}: ${r.reasonSummary.detail}`);
    }
  }
}

function runCase(name, { graph, scenario }, policyOrder = policy) {
  header(name);
  const planner = new Planner(scenario, { policyOrder });
  const plan = planner.run();
  for (const d of plan.decisions) showDecision(d);
  console.log(`  设备水位: ${JSON.stringify(plan.highWater)}`);

  const safe = simulate(scenario, { mode: 'safe', plan });
  const naive = simulate(scenario, { mode: 'naive' });
  console.log(`  安全执行: ${safe.passed ? '✔ 无覆盖' : '✘ ' + safe.hazards.length + ' 个 hazard'}`);
  console.log(`  朴素执行: ${naive.passed ? '无覆盖（未复现）' : '✘ 复现 ' + naive.hazards.length + ' 个覆盖 hazard'}`);
  for (const h of naive.hazards) {
    console.log(`    · [${h.kind}] ${h.detail ?? JSON.stringify(h)}`);
  }

  // 审计朴素轨迹（维护员视角：导入图 + 完成轨迹）
  const report = auditTrajectory(graph, naive.trajectory);
  console.log('  朴素轨迹审计:');
  for (const f of report.findings) console.log(`    - [${f.severity}] ${f.code}: ${f.message}`);
  if (!report.findings.length) console.log('    - 未发现问题');

  // 取消语义演示：取消回执时刻仍在飞的读取
  const cancelEvent = safe.events.find(e => e.kind === 'cancel_ack');
  if (cancelEvent) {
    console.log(`  取消回执 @tick${cancelEvent.tick}（${cancelEvent.detail}）`);
    for (const lease of cancelEvent.activeLeases) {
      console.log(`    仍在读: ${lease.tensor}（${lease.kind}）直到 ${lease.until ?? '外部事件'}`);
    }
    const r1 = planner.decisions.find(d => d.request === 'R1')?.liveness;
    if (r1) {
      const rel = earliestReleasable(r1, 'tmp');
      console.log(`  tmp 实际可释放: ${rel === null ? '无开放区间' : rel === Infinity ? '等待 read_done，静态不可定' : 'tick' + rel}`);
    }
  }

  // 任意 tick 的活跃性解释
  const some = plan.decisions.find(d => d.liveness);
  if (some) {
    const tick = some.arrivalTick;
    const alive = explainAt(some.liveness, tick);
    if (alive.length) {
      console.log(`  tick${tick} 仍活跃的范围:`);
      for (const a of alive) console.log(`    ${a.key} <- ${a.reason}`);
    }
  }
  return { plan, safe, naive, report };
}

console.log('# 小设备张量缓冲区：活跃性分析 / 内存计划 / 本地执行验证');
const policy = process.argv.includes('--reject-first')
  ? ['reject', 'wait', 'swap']
  : ['wait', 'swap', 'reject'];
console.log(`策略顺序: ${policy.join(' -> ')}（可用 --reject-first 对照）`);

runCase('场景 A 取消回执 ≠ 读取结束：下一请求草稿覆盖持久输出', scenarioCancelRace());
runCase('场景 B 互斥分支：静态不相交的臂共用槽位', scenarioMutex());
runCase('场景 C1 容量受限·等待策略：租约有界，推迟下一请求换安全', scenarioTight(),
  ['wait', 'swap', 'reject']);
runCase('场景 C2 容量受限·换空间策略：可搬移临时区局部换出，零等待', scenarioTight(),
  ['swap', 'wait', 'reject']);
runCase('场景 D 无界持久输出：等待/换空间均不可行，拒片段而独立路径继续', scenarioReject());
line();
console.log('完成。运行 node --test 可重放全部断言；src/cli/inspect.mjs 可导入外部图与轨迹。');
