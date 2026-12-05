# MOS 魔思 · Harness 执行器架构

## 1. 定位

MOS 魔思不是“给聊天窗口加几个工具”，而是一个本地 Harness：

```
用户目标
  → 召回记忆/知识库
  → 规划成任务 DAG
  → 依赖满足的节点并行执行
  → 每个节点内部跑 ReAct 工具循环
  → 节点输出校验，不通过带反思重试
  → 汇总成最终回答
  → 全程落盘，可恢复
```

它复用现有 Harness 的 Registry、Hooks、Approval、ReAct，不另造工具系统。

## 2. 设计约束

| 约束 | 影响 |
|---|---|
| 本地运行、零依赖 | 不引入 LangGraph / Temporal / 向量库 |
| 单进程 Node.js | 调度器用 Promise + 事件流，不依赖消息队列 |
| 模型可能胡编 | 每个节点必须拿工具结果当事实来源，汇总只引用节点结果 |
| 工具可能有副作用 | 保留 deny 规则和 hooks；默认跳过 ask 审批，但不跳过危险路径拦截 |
| 长任务会中断 | 每个节点结束写 `data/runs/<runId>.json`，支持 resume |
| 本地模型/中转站限流 | 节点并发默认 3，模型调用预算默认 40 次 |

## 3. 理论映射

| 理论 | 在执行器里的落点 |
|---|---|
| ReAct（Yao et al., 2022） | 每个 DAG 节点内部：思考 → 调工具 → 观察 → 再思考 |
| Plan-and-Execute | 先让规划器输出 DAG，再按图执行；计划本身可检查、可落盘 |
| Reflexion（Shinn et al., 2023） | 节点失败或校验不通过时，把失败原因写回下一次尝试 |
| DAG orchestration | 只启动依赖已完成的节点；独立节点并行 |
| Durable execution | 状态机落盘，节点级恢复，不从头重跑 |
| Context engineering | 规划前召回记忆/知识库；节点只带依赖结果，不塞完整历史 |
| Actor-Critic | 执行节点是 Actor，校验器是 Critic；Critic 只给通过/修正意见 |

没有上 Tree-of-Thoughts 或大规模多智能体辩论，原因是本地场景下模型调用成本和延迟会先失控。当前结构在“能力/成本/可恢复性”三者之间更接近帕累托前沿。

## 4. 模块

```
lib/executor.js     任务图执行器（本文件）
lib/agent.js        节点内 ReAct 循环
lib/registry.js     工具注册表
lib/hooks.js        钩子（可阻断/改写）
lib/approval.js     审批规则（deny 永远生效）
lib/memory.js       长期记忆 + 知识库检索
lib/modelcall.js    模型调用（OpenAI 兼容）
lib/harness.js      组装依赖
server.js           /api/agent/* 接口
```

## 5. 执行流程

### 5.1 目标进入

1. `session.start` / `user.message` 钩子可阻断或改写目标。
2. 如果开启记忆，调用 `recallMemories` + `searchKB`，拼成不超过 6000 字的上下文块。
3. 进入规划。

### 5.2 规划

规划器收到严格 JSON 约束：

```json
{
  "nodes": [
    {
      "id": "n1",
      "title": "短标题",
      "goal": "具体、可验证的节点目标",
      "deps": [],
      "tools": ["fs_read"],
      "verify": "怎么判断完成"
    }
  ],
  "final": "最终交付物"
}
```

规范化阶段做四件事：

1. 丢弃空目标节点，id 去重。
2. `deps` 只保留有效 id，去掉自依赖。
3. 检测环；有环退回单节点。
4. 节点数超过 `maxNodes` 截断。

规划失败、输出不是 JSON、或模型不可用时，退回一个“直接执行”节点。执行器不会因为规划器故障而停摆。

### 5.3 调度

调度器维护三张表：

- `pending`：还没开始的节点
- `running`：正在执行的节点
- `nodeResults`：已完成/失败/阻断的结果

循环：

```
while pending 或 running:
  依赖失败的节点 → blocked
  ready = 依赖全部 done 的节点
  按并发上限启动 ready
  await Promise.race(running)
```

关键点：

- 独立节点真正并行，不按数组顺序串行。
- 依赖节点失败，下游标记 `blocked`，不会空等。
- 如果还有 pending 但没有任何 running，说明依赖无法满足，统一标记 blocked，避免死锁。
- 每个节点结束立即落盘，恢复时只跑未完成节点。

### 5.4 节点执行

每个节点创建一个独立的 `AgentHarness` 实例，避免并行时共享 `modelCfg` 和状态。

节点提示词只包含：

- 总目标
- 当前节点目标
- 直接依赖节点的结果（截断）
- 上次校验失败的修正意见

节点内部仍然是 ReAct：

```
调模型 → 要工具 → 钩子 → 审批 → 执行 → 结果回填 → 再调模型
```

节点级保护：

- `maxSteps` 默认 6，防止一个节点无限工具循环。
- 同一工具 + 同一参数重复调用会触发 `loop_detected`，强制收尾。
- 瞬时工具错误重试 1 次；参数错误、未知工具不重试。
- 工具结果按 `maxToolResultChars` 截断，避免撑爆上下文。
- 步数耗尽后强制让模型基于已有结果收尾，不把半成品丢掉。

### 5.5 校验与反思

默认对每个节点开启校验（请求里传 `verify:false` 可关闭，单节点任务也可关掉以省一次模型调用）。校验器收到：

- 总目标
- 节点目标
- 验收标准
- 工具证据（工具名 + 状态）
- 节点输出

返回：

```json
{"pass": false, "reason": "没有读取实际文件", "fix": "先调用 fs_read 再总结"}
```

不通过时，把 `fix` 写进下一轮节点提示词，最多重试 `maxRetries` 次（默认 1）。仍不通过则保留输出，但标记 `verified: false`，汇总时说明。

校验器本身失败或输出无法解析时默认放行，避免“校验器坏了导致任务全挂”。

### 5.6 汇总

- 只有一个成功节点且没有失败节点：直接用它，省一次模型调用。
- 多节点：把所有节点结果按拓扑顺序拼给汇总器，要求只引用节点事实、先结论后证据、未完成节点要说明。
- 汇总调用失败：直接拼接节点结果，保证有输出。

## 6. 预算

| 预算 | 默认 | 行为 |
|---|---|---|
| 节点并发 | 3 | 超过的节点排队 |
| 最大节点数 | 8 | 规划阶段截断 |
| 单节点步数 | 6 | 用完强制收尾 |
| 全局模型调用 | 40 | 用完停止，返回已完成部分 |
| 全局时长 | 600s | 超时停止 |

预算不是“建议”，是硬停止：`_checkBudget` 在每个节点开始、每次校验、每次汇总前检查。

## 7. 持久化与恢复

每次运行写一个文件：

```
data/runs/run_xxxxxxxx.json
```

保存内容：

- 目标、模型、状态、起止时间
- 规划 DAG
- 每个节点的状态、尝试次数、耗时、校验结果
- 每个节点的最终文本（截断 8000 字）
- 工具调用摘要

恢复流程：

1. `GET /api/agent/runs` 找到 runId。
2. `POST /api/agent/resume`。
3. 已 `done` 的节点直接复用结果；失败/未开始的节点重新执行。
4. 汇总后写回同一个文件。

已完成的运行直接返回，不重复跑。

## 8. 权限模型

执行器默认 `autoApprove: true`：

- `deny` 规则仍然生效（系统目录、危险路径）。
- `tool.before` / `tool.after` 钩子仍然生效。
- 只有 `ask` 被跳过，并发出 `node.approval` 事件。

这对应“全部自动，但保留刹车”的策略。需要人工确认时，把请求里的 `autoApprove` 设为 `false`。

## 9. 事件协议

`POST /api/agent/run` 返回 SSE，事件类型：

| 事件 | 说明 |
|---|---|
| `run.start` | 开始，带 goal / model / resumed |
| `context.ready` | 记忆/知识库召回完成 |
| `plan.created` | DAG 生成，带 nodes |
| `node.start` | 节点开始 |
| `node.token` | 节点增量正文 |
| `node.tool` | 节点工具调用/结果/错误 |
| `node.approval` | 自动审批事件 |
| `node.retry` | 校验失败，带修正意见 |
| `verify.result` | 校验结果 |
| `node.done` | 节点结束，带 status/ms/verified |
| `node.failed` | 节点异常 |
| `synthesis.skipped` | 单节点，跳过汇总 |
| `synthesis.fallback` | 汇总失败，回退拼接 |
| `run.result` | 最终结果 |
| `run.end` | 运行结束 |
| `result` | 兼容旧前端的最终结果 |

## 10. API

### 运行

```bash
curl -N -X POST http://127.0.0.1:8787/api/agent/run \
  -H "Content-Type: application/json" \
  -d '{"prompt":"读取工作区的 notes.md，统计行数并写入 result.txt","configId":"cfg_xxx"}'
```

可选参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `maxNodes` | 8 | 最大节点数 |
| `concurrency` | 3 | 节点并发 |
| `verify` | true | 是否校验节点输出 |
| `useMemory` | true | 是否召回记忆/知识库 |
| `autoApprove` | true | 跳过 ask 审批 |
| `systemPrompt` | 配置里的 | 追加系统提示 |

### 规划

```bash
POST /api/agent/plan
{"prompt":"...", "configId":"cfg_xxx"}
```

返回 `nodes`、`steps`、`source`。

### 运行记录

```bash
GET /api/agent/runs
GET /api/agent/run/<runId>
POST /api/agent/resume
{"runId":"run_xxx","configId":"cfg_xxx"}
```

### 兼容旧接口

`POST /api/harness/run` 默认还是 ReAct 引擎；传 `{"engine":"executor"}` 会转到新执行器。

## 11. 失败模式

| 现象 | 处理 |
|---|---|
| 规划器返回非 JSON | 退回单节点，不阻塞 |
| 规划出环 | 退回单节点 |
| 节点模型调用失败 | 重试 1 次；仍失败则标记 failed，下游 blocked |
| 工具瞬时错误 | 重试 1 次 |
| 工具参数 JSON 错 | 直接把错误回填给模型，不执行 |
| 审批 deny | 永远拒绝，回填原因 |
| 模型调用预算耗尽 | 停止新节点，汇总已完成部分 |
| 用户取消 | AbortSignal 传到节点，标记 aborted |
| 进程重启 | 从 `data/runs` 恢复未完成节点 |

## 12. 为什么是“当前约束下的最优”

1. **比纯 ReAct 强**：纯 ReAct 所有步骤挤在一个上下文里，长任务容易忘目标、重复调工具；DAG 把目标固定在每个节点提示词里。
2. **比纯 Plan-and-Execute 强**：纯计划执行不会根据工具结果修正；这里节点内部仍是 ReAct，且校验失败会反思重试。
3. **比多智能体群便宜**：多智能体辩论的 token 成本随角色数线性上升；这里只有执行者和校验器两个角色。
4. **比工作流引擎轻**：没有外部依赖、队列、数据库；状态就是一个 JSON 文件，单文件 exe 也能跑。
5. **可恢复**：节点级落盘，长任务中断不用从头再来。

代价也要说清楚：

- 规划器和校验器会增加模型调用，简单任务建议 `verify:false` 或直接用 ReAct。
- 节点之间只共享文本结果，不共享完整上下文；跨节点细节要靠节点自己写清楚。
- 当前检查点只记录文件元信息，不是完整文件快照，不能替代 git 回滚。
