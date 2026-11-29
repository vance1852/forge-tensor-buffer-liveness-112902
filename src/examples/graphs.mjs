/**
 * 示例规程与请求组合。所有示例都以 DSL 文本声明，便于维护员导入导出与重跑。
 */

import { parseGraph } from '../core/parser.mjs';
import { Scenario } from '../core/planner.mjs';

/**
 * 动机场景的图：
 *   tmp 为共享中间缓冲；body 是它的视图。
 *   preview 臂把 body 异步发出（消费者 read_done 前持续读）；
 *   persistent 臂把 tail 作为持久输出（release 前不可覆盖）；
 *   finish 原地更新 tmp——若过早复用，持久输出会读到下一条草稿。
 */
export const MOTIVATING_DSL = `
buffer tmp bytes 32 align 8
view body = tmp[0:16]
view tail = tmp[16:32]
buffer draft bytes 32 align 8
op prepare uses body duration 2
fork f0 when usePreview {
  op emitPreview uses body emits body async consume body until read_done duration 1
} else {
  op emitTail uses tail emits tail as persistent duration 1
}
op finish uses tmp in_place tmp duration 1
choice f0 then=preview else=persistent
schedule maxActive 2
`;

export function motivatingGraph() {
  return parseGraph(MOTIVATING_DSL, 'motivating').graph;
}

/** 小设备：40 字节、8 对齐、最多 2 个并发批次（取自旧 records 的 small 档） */
export function smallDevice() {
  return { id: 'small', bytes: 40, align: 8, maxActive: 2 };
}
export function largeDevice() {
  return { id: 'large', bytes: 96, align: 8, maxActive: 2 };
}

/**
 * 场景 A（事故现场）：
 * R1 走 preview 臂，tick1 发出 body 后 tick2 收到取消（停发），
 * 但消费者 read_done 要到 tick5；R2 在 tick3 到达。
 * 朴素按返回时间复用 => body 在 tick2 后被 R2 草稿覆盖，R1 消费者读到脏数据。
 */
export function scenarioCancelRace(device = smallDevice()) {
  const graph = motivatingGraph();
  const scenario = new Scenario();
  scenario.addDevice(device);
  scenario.addRequest(graph, {
    id: 'R1', arrivalTick: 0,
    choiceOf: { usePreview: 'preview' },
    cancelTick: 2,
    readDone: { body: 5 },
  }, { fragments: [['tmp']] });
  scenario.addRequest(graph, {
    id: 'R2', arrivalTick: 3,
    choiceOf: { usePreview: 'persistent' },
    releases: { tail: 9 },
  }, { fragments: [['tmp'], ['draft']] });
  return { graph, scenario };
}

/** 场景 B：互斥分支的两臂各自产生局部缓冲，静态不相交，可共用槽位 */
export const MUTEX_DSL = `
buffer feature bytes 16 align 8
op route uses feature duration 1
fork arm when mode {
  buffer left bytes 24 align 8
  op leftOp uses feature writes left bytes 24 emits left duration 2
} else {
  buffer right bytes 24 align 8
  op rightOp uses feature writes right bytes 24 emits right as persistent duration 2
}
op merge uses feature duration 1
choice arm then=left else=right
schedule maxActive 1
`;

export function scenarioMutex(device = { id: 'edge', bytes: 48, align: 8, maxActive: 1 }) {
  const { graph } = parseGraph(MUTEX_DSL, 'mutex');
  const scenario = new Scenario();
  scenario.addDevice(device);
  scenario.addRequest(graph, {
    id: 'M1', arrivalTick: 0, choiceOf: { mode: 'left' },
  });
  scenario.addRequest(graph, {
    id: 'M2', arrivalTick: 4, choiceOf: { mode: 'right' }, releases: { right: 9 },
  });
  return { graph, scenario };
}

/**
 * 场景 C：容量极小，放不下两条大临时区。
 * T1 的 mid 带固定时长异步租约（普通临时存储，可搬移），T2 到达时容量不足：
 *   wait  租约有界 => 可等待，给延迟代价
 *   swap  mid 可搬移 => 局部换出到暂存区，原槽即时复用
 * 通过 policyOrder 切换，演示两种排法各自的代价与原因。
 */
export const TIGHT_DSL = `
buffer big bytes 40 align 8
buffer mid bytes 24 align 8
op fill uses big writes mid bytes 24 async consume mid for 6 duration 2
op drain uses mid duration 1
schedule maxActive 2
`;

export function scenarioTight(device = { id: 'tiny', bytes: 72, align: 8, maxActive: 2 }) {
  const { graph } = parseGraph(TIGHT_DSL, 'tight');
  const scenario = new Scenario();
  scenario.addDevice(device);
  scenario.addRequest(graph, {
    id: 'T1', arrivalTick: 0,
  }, { fragments: [['big'], ['mid']] });
  scenario.addRequest(graph, {
    id: 'T2', arrivalTick: 3,
  }, { fragments: [['big'], ['mid']] });
  return { graph, scenario };
}

/**
 * 场景 D：持久输出不可搬移且没有 release 计划（开放区间）。
 * 等待不可行（无界）、换空间不可行（不可搬移）=> 拒关联片段；
 * 独立监视请求绑定独立设备，不受影响继续运行。
 */
export const REJECT_DSL = `
buffer blob bytes 40 align 8
view head = blob[0:16]
op hold uses blob emits head as persistent duration 1
schedule maxActive 4
`;

export function scenarioReject(device = { id: 'tiny', bytes: 56, align: 8, maxActive: 4 }) {
  const { graph } = parseGraph(REJECT_DSL, 'reject');
  const scenario = new Scenario();
  scenario.addDevice(device);
  // 不提供 releases：head 成为无界持久输出，blob 槽位永不释放
  scenario.addRequest(graph, {
    id: 'P1', arrivalTick: 0,
  }, { fragments: [['blob']] });
  scenario.addRequest(graph, {
    id: 'P2', arrivalTick: 2,
  }, { fragments: [['blob']] });
  // 独立控制路径：独立设备，主片段被拒时它照常准入
  scenario.addDevice({ id: 'monitor', bytes: 64, align: 8, maxActive: 4 });
  scenario.addRequest(graph, {
    id: 'W1', arrivalTick: 1,
  }, { deviceId: 'monitor', independent: true });
  return { graph, scenario };
}

/** 独立控制路径：小监视请求绑定独立设备，与主设备的取消竞争互不干扰 */
export function scenarioWithIndependentPath() {
  const { graph, scenario } = scenarioCancelRace();
  scenario.addDevice({ id: 'monitor', bytes: 64, align: 8, maxActive: 4 });
  scenario.addRequest(graph, {
    id: 'C1', arrivalTick: 1, choiceOf: { usePreview: 'preview' }, readDone: { body: 4 },
  }, { deviceId: 'monitor', independent: true });
  return { graph, scenario };
}
