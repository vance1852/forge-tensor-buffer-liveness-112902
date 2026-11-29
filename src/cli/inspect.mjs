/**
 * 维护员审计入口：导入另一张图（DSL 或图 JSON）与一份完成轨迹 JSON，
 * 检查真实槽位与仍在使用的范围，定位可能读到被覆盖内容的位置。
 *
 * 用法：
 *   node src/cli/inspect.mjs --graph <program.txt|graph.json> --trajectory <trajectory.json> [--slots <slots.json>]
 *   node src/cli/inspect.mjs --scenario <scenario.json>            # 内置重跑并审计
 */

import { readFile } from 'node:fs/promises';
import { parseGraph } from '../core/parser.mjs';
import { Graph } from '../core/ir.mjs';
import { auditTrajectory, formatAuditReport } from '../core/replay.mjs';
import { importScenario } from '../core/scenario.mjs';
import { Planner } from '../core/planner.mjs';
import { simulate } from '../core/simulator.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i].startsWith('--')) args[argv[i].slice(2)] = argv[++i];
  }
  return args;
}

async function loadGraph(path) {
  const text = await readFile(path, 'utf8');
  if (path.endsWith('.json')) return Graph.fromJSON(JSON.parse(text));
  return parseGraph(text, 'imported').graph;
}

async function main() {
  const args = parseArgs(process.argv);

  if (args.scenario) {
    const json = JSON.parse(await readFile(args.scenario, 'utf8'));
    const { scenario, graphs } = await importScenario(json);
    const plan = new Planner(scenario).run();
    const safe = simulate(scenario, { mode: 'safe', plan });
    const naive = simulate(scenario, { mode: 'naive' });
    console.log('安全模式:', safe.passed ? '通过' : `${safe.hazards.length} 个 hazard`);
    console.log('朴素模式:', naive.passed ? '通过' : `${naive.hazards.length} 个 hazard`);
    const report = auditTrajectory(
      new Map(naive.trajectory.requests.map(r => [r.id, graphs.get(r.graphId)])),
      naive.trajectory,
    );
    console.log(formatAuditReport(report));
    process.exitCode = report.passed ? 0 : 2;
    return;
  }

  if (!args.graph || !args.trajectory) {
    console.error('需要 --graph 与 --trajectory 参数（或使用 --scenario）');
    process.exit(1);
  }
  const graph = await loadGraph(args.graph);
  const trajectory = JSON.parse(await readFile(args.trajectory, 'utf8'));
  const opts = {};
  if (args.slots) opts.actualSlots = JSON.parse(await readFile(args.slots, 'utf8'));
  const report = auditTrajectory(graph, trajectory, opts);
  console.log(formatAuditReport(report));
  process.exitCode = report.passed ? 0 : 2;
}

main().catch(err => { console.error('审计失败:', err.message); process.exit(1); });
