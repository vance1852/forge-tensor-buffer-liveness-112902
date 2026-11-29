import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGraph } from '../src/core/parser.mjs';

test('解析 buffer/view/op/fork/choice 并还原 IR', () => {
  const src = `
    buffer tmp bytes 32 align 8
    view body = tmp[0:16]
    op prepare uses body duration 2
    fork f0 when usePreview {
      op emitPreview uses body emits body async consume body until read_done duration 1
    } else {
      op emitTail uses tmp emits tmp as persistent duration 1
    }
    op finish uses tmp in_place tmp duration 1
    choice f0 then=preview else=persistent
    schedule maxActive 2
  `;
  const { graph, schedule } = parseGraph(src, 'g');
  assert.equal(graph.id, 'g');
  assert.equal(graph.tensors.get('tmp').bytes, 32);
  assert.deepEqual(graph.resolveRange('body'), { root: 'tmp', start: 0, end: 16 });
  assert.equal(graph.branches.get('f0').thenChoice, 'preview');
  assert.equal(graph.branches.get('f0').elseChoice, 'persistent');
  assert.equal(schedule.maxActive, 2);
  assert.deepEqual(graph.order, ['prepare', { fork: 'f0' }, 'finish']);
});

test('线性化按分支选择只保留一条臂', () => {
  const src = `
    buffer x bytes 8
    fork f when mode { op a uses x duration 1 } else { op b uses x duration 1 }
    choice f then=left else=right
  `;
  const { graph } = parseGraph(src);
  assert.deepEqual(graph.linearize({ mode: 'left' }).map(o => o.id), ['a']);
  assert.deepEqual(graph.linearize({ mode: 'right' }).map(o => o.id), ['b']);
});

test('op 的 writes/async/emit/in_place 子句都被解析', () => {
  const src = `
    buffer big bytes 40
    buffer mid bytes 24
    op fill uses big writes mid bytes 24 async consume mid for 6 duration 2
    op publish uses mid emits mid as persistent duration 1
  `;
  const { graph } = parseGraph(src);
  const fill = graph.ops.get('fill');
  assert.deepEqual(fill.outputs, ['mid']);
  assert.equal(fill.asyncConsumes[0].duration, 6);
  assert.equal(graph.ops.get('publish').persistent, true);
});

test('视图越界与未知引用被 validate 拦截', () => {
  const bad = `
    buffer tmp bytes 8
    view over = tmp[4:16]
  `;
  assert.throws(() => parseGraph(bad), /越出父级存储范围/);
  const missing = `op ghost uses nope duration 1`;
  assert.throws(() => parseGraph(missing), /未知张量/);
});

test('顶层 op 进入执行顺序（回归：曾被丢弃导致 emit 不生效）', () => {
  const { graph } = parseGraph(`
    buffer blob bytes 8
    op hold uses blob emits blob as persistent duration 1
  `);
  assert.deepEqual(graph.order, ['hold']);
});

test('关键字可作为 choice 标签与分支取值', () => {
  const { graph } = parseGraph(`
    buffer x bytes 8
    fork f when c { op a uses x duration 1 } else { op b uses x duration 1 }
    choice f then=preview else=persistent
  `);
  assert.equal(graph.branches.get('f').thenChoice, 'preview');
  assert.equal(graph.branches.get('f').elseChoice, 'persistent');
});
