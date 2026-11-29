import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGraph } from '../src/core/parser.mjs';
import {
  analyzeLiveness, explainAt, earliestReleasable, computeDisjointPairs,
} from '../src/core/liveness.mjs';

const cancelRaceGraph = () => parseGraph(`
  buffer tmp bytes 32 align 8
  view body = tmp[0:16]
  view tail = tmp[16:32]
  op prepare uses body duration 2
  fork f0 when usePreview {
    op emitPreview uses body emits body async consume body until read_done duration 1
  } else {
    op emitTail uses tail emits tail as persistent duration 1
  }
  op finish uses tmp in_place tmp duration 1
  choice f0 then=preview else=persistent
`).graph;

test('异步消费把活跃区间拉长到 read_done，而非算子返回时刻', () => {
  const graph = cancelRaceGraph();
  const res = analyzeLiveness(graph, {
    id: 'R1', arrivalTick: 0, choiceOf: { usePreview: 'preview' },
    cancelTick: 2, readDone: { body: 5 },
  });
  const tmp = res.liveRanges.find(r => r.root === 'tmp');
  assert.equal(tmp.end, 5);
  const lease = tmp.reads.find(r => r.kind === 'async-lease');
  assert.ok(lease, '应存在 async-lease 读者');
  assert.equal(lease.to, 5);
});

test('取消回执只停发之后的算子，起点等于取消时刻的在飞算子仍执行', () => {
  const graph = cancelRaceGraph();
  const res = analyzeLiveness(graph, {
    id: 'R1', arrivalTick: 0, choiceOf: { usePreview: 'preview' },
    cancelTick: 2, readDone: { body: 5 },
  });
  assert.ok(res.timeline.find(t => t.op === 'emitPreview' && !t.cancelled));
  assert.ok(res.timeline.find(t => t.op === 'finish' && t.cancelled));
});

test('缺 read_done 时区间保持开放，可释放时刻为无穷', () => {
  const graph = cancelRaceGraph();
  const res = analyzeLiveness(graph, {
    id: 'R1', arrivalTick: 0, choiceOf: { usePreview: 'preview' }, cancelTick: 2,
  });
  const tmp = res.liveRanges.find(r => r.root === 'tmp');
  assert.equal(tmp.open, true);
  assert.equal(earliestReleasable(res, 'tmp'), Infinity);
});

test('持久输出在 release 前一直活跃，release 后闭合', () => {
  const graph = cancelRaceGraph();
  const open = analyzeLiveness(graph, {
    id: 'P', arrivalTick: 0, choiceOf: { usePreview: 'persistent' },
  });
  const blob = open.liveRanges.find(r => r.root === 'tmp');
  assert.equal(blob.open, true);
  const closed = analyzeLiveness(graph, {
    id: 'P', arrivalTick: 0, choiceOf: { usePreview: 'persistent' }, releases: { tail: 9 },
  });
  assert.equal(closed.liveRanges.find(r => r.root === 'tmp').end, 9);
});

test('explainAt 指出是哪个消费者让范围仍活跃', () => {
  const graph = cancelRaceGraph();
  const res = analyzeLiveness(graph, {
    id: 'R1', arrivalTick: 0, choiceOf: { usePreview: 'preview' },
    cancelTick: 2, readDone: { body: 5 },
  });
  const alive = explainAt(res, 3);
  const tmp = alive.find(a => a.root === 'tmp');
  assert.ok(tmp);
  assert.match(tmp.reason, /read_done|异步消费者/);
});

test('原地更新推进存储代，旧代读到窗口结束', () => {
  const graph = parseGraph(`
    buffer t bytes 16
    op step uses t in_place t duration 2
  `).graph;
  const res = analyzeLiveness(graph, { id: 'X', arrivalTick: 0 });
  const gens = new Set(res.liveRanges.map(r => r.generation));
  assert.ok(gens.has(0) && gens.has(1));
  const oldRead = res.liveRanges.find(r => r.generation === 0)
    .reads.find(r => r.kind === 'inplace-read');
  assert.equal(oldRead.to, 2);
});

test('互斥分支两臂的局部存储被识别为静态不相交', () => {
  const graph = parseGraph(`
    buffer feature bytes 16
    fork arm when mode {
      buffer left bytes 24
      op leftOp uses feature writes left bytes 24 duration 2
    } else {
      buffer right bytes 24
      op rightOp uses feature writes right bytes 24 duration 2
    }
  `).graph;
  const pairs = computeDisjointPairs(graph);
  assert.ok(pairs.some(p =>
    (p.a === 'left' && p.b === 'right') || (p.a === 'right' && p.b === 'left')));
});

test('同一根的视图与根共享存储，区间解析到同一 root', () => {
  const graph = cancelRaceGraph();
  assert.equal(graph.resolveRange('body').root, 'tmp');
  assert.equal(graph.resolveRange('tail').root, 'tmp');
});
