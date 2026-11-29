# 小设备张量缓冲区：活跃性分析 / 内存计划 / 本地执行验证

推理服务在小设备上复用中间张量缓冲区。核心风险是：某条分支在**发出结果后仍异步读取它的视图**，
而前台紧接着收到下一条请求；若只按算子返回时间复用缓冲区，持久输出就会读到下一条请求的草稿。

本项目用 Node.js（仅标准库）实现一条完整工具链，把这个问题从“凭经验推迟复用”变成可重跑、可审计的工程判断：

```
DSL 规程 ──parser──▶ IR ──liveness──▶ 活跃区间（谁让范围仍活着）
                                   │
                    planner ───────┤  槽位计划（容量/对齐/并发批次约束）
                                   │  准入决策：等待 / 局部换空间 / 拒发
                                   ▓
              simulator（safe 对照 naive）──▶ 完成轨迹
                                   │
                    replay 审计 ───┴──▶ 真实槽位 × 在飞读取 → 覆盖定位
```

## 关键语义

- **范围**：字节半开区间 `[start, end)`，端点相接不算交叠；视图沿 `viewOf` 链解析到根张量。
- **活跃区间**：根存储按生成代（generation）记录，从产生它的写开始，到**最后一个实际读者**结束。
  让区间延长的不是算子返回，而是：
  - 同步读者（算子执行窗口）
  - 原地更新对旧代的读
  - **异步消费**（`async consume … until read_done` / `for n`）
  - **出逃/持久输出**（`emit … as persistent`，需显式 `release`）
- **取消回执 ≠ 读取结束**：`cancel_notice` 只表示停止提交*之后*的新算子；
  已在飞行的异步读取继续，直到 `read_done`。复用基于**实际可释放范围**，不是取消时刻。
- **互斥分支**：定义在 fork 不同臂里的局部存储静态不相交，运行时仅一侧实体化，
  即使时间区间表面交叠也允许共用槽位；该豁免**不跨请求**生效。

## 目录

| 路径 | 职责 |
| --- | --- |
| `src/core/ir.mjs` | 张量/视图/算子/分支/图的中间表示与校验 |
| `src/core/parser.mjs` | 规程 DSL 解析 |
| `src/core/liveness.mjs` | 活跃性分析、生成代、互斥不相交、开放区间 |
| `src/core/planner.mjs` | 设备模型、二维（偏移×时间）槽位分配、准入决策 |
| `src/core/simulator.mjs` | 离散事件执行器，safe / naive 双模式，产出完成轨迹 |
| `src/core/replay.mjs` | 导入图+轨迹，独立重建槽位并审计覆盖 |
| `src/core/scenario.mjs` | 场景 JSON 导入导出，兼容旧 `records.json` |
| `src/examples/graphs.mjs` | 四个请求组合示例 |
| `src/cli/demo.mjs` | 端到端演示 |
| `src/cli/inspect.mjs` | 维护员审计入口 |
| `test/` | 39 个 node:test 断言 |
| `fixtures/`、`input.mjs` | 前序任务的资料读取入口与校验清单（保持可用） |

## 运行

```bash
node --test            # 全部断言（含原有 fixtures 测试）
npm run demo           # 四个场景的规划/执行/审计对照
node input.mjs         # 查看源声明大小与记录根字段（前序入口）
```

## DSL 速览

```
buffer tmp bytes 32 align 8
view body = tmp[0:16]
op prepare uses body duration 2
fork f0 when usePreview {
  op emitPreview uses body emits body async consume body until read_done duration 1
} else {
  op emitTail uses tail emits tail as persistent duration 1
}
op finish uses tmp in_place tmp duration 1
choice f0 then=preview else=persistent
schedule maxActive 2
```

子句：`writes <t> bytes <n>`、`uses …`、`in_place …`、`emits … [as persistent]`、
`async consume <t> until read_done | for <n>`、`duration <n>`。
块内也可用独立语句 `consume …` / `emit …`。

## 三种准入排法

规划器对一条新请求按可配置顺序评估（默认 `wait → swap → reject`）：

1. **等待 wait**：阻塞区间都有有限结束 tick 时可行。给出推迟 tick、阻塞者与原因。
2. **局部换空间 swap**：占用是可搬移临时存储（或标了 relocatable 的出逃视图）时，
   把它换到独立暂存槽，在飞读取随之改道，原槽即时复用；给出暂存字节代价与换回时刻。
   持久且不可搬移的输出不能换出。
3. **拒发 reject**：无法同时保持输出可读性与内存上限时，拒掉关联片段，
   独立设备上的独立路径继续运行。

`maxActive`（可同时活动批次数）满时直接拒发并说明原因；所有槽位起始按设备 `align` 对齐，
保留总量不得超过设备 `bytes`。

## 审计

维护员可导入**另一张图**与一份**完成轨迹**（本地产出或外部系统导出）：

```bash
node src/cli/inspect.mjs --graph program.txt --trajectory trajectory.json [--slots actual.json]
node src/cli/inspect.mjs --scenario scenario.json
```

审计器独立重放事件、重建槽位占用与在飞读取，定位 `read-after-overwrite` 与
`cross-request-slot-share`，并对“读区间已闭合后的错峰复用”和“同图互斥分支共用”放行，
不误伤合法并发。退出码 `0` 通过、`2` 发现覆盖风险。
