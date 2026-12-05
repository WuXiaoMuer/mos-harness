# MOS Harness

MOS 魔思的 Harness 层：工具注册、钩子拦截、审批策略、ReAct 循环、子代理、检查点。

> 任务图执行器（规划 → 并行节点 → 校验 → 汇总 → 恢复）见 [AGENT-EXECUTOR.md](./AGENT-EXECUTOR.md)。

## 架构

```
┌─────────────────────────────────────────────────┐
│                  AgentHarness                    │
│  ┌────────────┐  ┌──────────┐  ┌─────────────┐  │
│  │  规划器     │  │ ReAct    │  │  子代理      │  │
│  │  plan()    │  │ run()    │  │ spawn*()    │  │
│  └────────────┘  └────┬─────┘  └─────────────┘  │
│                        │                          │
│         ┌──────────────┼──────────────┐           │
│         ▼              ▼              ▼           │
│   ┌──────────┐  ┌──────────┐  ┌──────────┐       │
│   │ Registry │  │  Hooks   │  │ Approval │       │
│   │ 工具注册  │  │ 钩子拦截  │  │ 审批策略  │       │
│   └──────────┘  └──────────┘  └──────────┘       │
└─────────────────────────────────────────────────┘
```

## 核心模块

| 模块 | 作用 |
|---|---|
| `lib/registry.js` | 工具注册表，支持插件、MCP 风格 schema |
| `lib/hooks.js` | 钩子系统，可阻断/改写流程 |
| `lib/approval.js` | 审批策略引擎，规则匹配 + 手动确认 |
| `lib/agent.js` | ReAct 循环、规划器、子代理、检查点 |
| `lib/executor.js` | 任务图执行器：DAG 规划、并行调度、校验、持久化、恢复 |
| `lib/builtin-tools.js` | 把内置工具注册进 registry |
| `lib/modelcall.js` | 模型调用封装（兼容流式/非流式） |
| `lib/harness.js` | 把以上组装起来 |

## ReAct 循环

```
用户任务
  ↓
[step 1] 调模型 → 模型要求调工具
  ↓          ├─ 钩子 tool.before（可阻断）
  ↓          ├─ 审批策略（allow/ask/deny）
  ↓          ├─ 执行工具
  ↓          └─ 钩子 tool.after
  ↓
把结果喂回模型
  ↓
[step 2] 调模型 → 拿到最终答案 → 结束
```

**防死循环**：同一工具+参数重复调用时立即中止，并让模型给出结论。

## 工具注册

### 内置工具（13 个）

| 分组 | 工具 |
|---|---|
| fs | `fs_list` `fs_read` `fs_write` `fs_mkdir` `fs_delete` `fs_search` |
| shell | `shell_exec` |
| net | `net_fetch` |
| sys | `sys_info` `sys_processes` |
| agent | `note_write` `note_read` `note_list` |

### 注册插件工具

```bash
curl -X POST http://127.0.0.1:8787/api/harness/tools \
  -H "Content-Type: application/json" \
  -d '{
    "name": "my_tool",
    "desc": "查询内部系统",
    "endpoint": "https://your-server.com/tool",
    "danger": "net",
    "args": { "query": "string 关键词" }
  }'
```

模型调用时，参数会 POST 到你的 endpoint：

```json
{ "args": { "query": "xxx" }, "context": { "tool": "my_tool", "workspace": "..." } }
```

你的服务返回 JSON 即可作为工具结果。

## 钩子系统

### 钩子点

| 钩子点 | 时机 | payload |
|---|---|---|
| `session.start` | 会话开始 | `{ runId, prompt }` |
| `session.end` | 会话结束 | `{ runId, status }` |
| `user.message` | 用户消息前 | `{ text, images }` |
| `tool.before` | 工具执行前 | `{ name, args, id }` |
| `tool.after` | 工具执行后 | `{ name, args, result }` |
| `task.step` | 每步结束 | `{ step, results }` |
| `error` | 出错时 | `{ error, step }` |

### 约定

```js
// 阻断
return { block: true, reason: '包含敏感词' };

// 改写（user.message 有效）
return { modified: '改写后的文本' };
```

### 注册钩子

```bash
curl -X POST http://127.0.0.1:8787/api/harness/hooks \
  -H "Content-Type: application/json" \
  -d '{
    "point": "tool.before",
    "script": "if (payload.name === \"shell_exec\" && payload.args.command.includes(\"rm\")) return { block: true, reason: \"禁止删除\" };",
    "name": "no-rm"
  }'
```

## 审批策略

### 规则格式

```json
{
  "id": "rule_1",
  "enabled": true,
  "tool": "fs_write",
  "danger": "write",
  "pathPattern": "*.md",
  "commandPattern": "rm",
  "action": "allow",
  "reason": "说明"
}
```

字段全部可选，命中越多条件越精确。

| action | 行为 |
|---|---|
| `allow` | 直接执行 |
| `ask` | 请求确认（前端弹窗 / API 轮询） |
| `deny` | 拒绝执行 |

### 默认规则

- `C:/Windows/**`、`C:/Program Files/**` → deny
- `danger: exec` → ask
- `danger: net` → ask
- 其他 → allow

### 待审批处理

```bash
# 查看
GET /api/harness/approval/pending

# 批准
POST /api/harness/approval/resolve
{ "id": "apr_xxx", "approved": true }

# 拒绝
{ "id": "apr_xxx", "approved": false, "reason": "不批" }
```

## 子代理

独立上下文的子任务执行器：

```bash
POST /api/harness/subagent
{ "task": "统计 src 目录行数", "configId": "cfg_xxx" }
```

并行多个：

```bash
POST /api/harness/parallel
{ "tasks": ["任务A", "任务B", "任务C"], "configId": "cfg_xxx" }
```

## 规划器

```bash
POST /api/harness/plan
{ "prompt": "做一个 TODO 应用", "configId": "cfg_xxx" }
```

返回拆解后的步骤列表。

## Agent 运行（SSE）

```bash
curl -N -X POST http://127.0.0.1:8787/api/harness/run \
  -H "Content-Type: application/json" \
  -d '{"prompt":"检查工作区文件并汇总","configId":"cfg_xxx"}'
```

事件流：

| 事件 | 说明 |
|---|---|
| `run.start` | 开始 |
| `step.start` / `step.done` | 每一步 |
| `token` | 增量文本 |
| `tool.call` | 要调工具 |
| `tool.result` / `tool.error` | 工具结果 |
| `tool.blocked` / `tool.denied` / `tool.rejected` | 被拦/拒/否 |
| `approval.request` / `approval.granted` | 审批 |
| `loop_detected` | 检测到死循环 |
| `result` | 最终结果 |
| `run.end` | 结束 |

## 检查点

保存工作区快照，可回溯：

```bash
# 创建
POST /api/harness/checkpoint
{ "runId": "run_xxx", "label": "改代码前" }

# 列出
GET /api/harness/checkpoint?runId=run_xxx
```

快照存 `data/checkpoints/`，记录文件名、大小、修改时间。

## 前端入口

**设置 → 工具与数据**：

- 🤖 **Agent 工具** —— 查看/注册/卸载插件
- 🪝 **钩子** —— 注册拦截脚本、看触发日志
- 🛡 **审批策略** —— 规则开关、待审批列表
- 🧠 **Agent 运行** —— 规划、子代理、并行、实跑

## 测试

```bash
node test-harness.js      # 单元 50 项
node test-harness-e2e.js  # 集成 26 项（自带 mock 上游）
```

集成测试不依赖真实 API，用本地 mock 服务验证全链路。

## 完整测试矩阵

| 套件 | 项数 |
|---|---|
| test-harness.js | 50 |
| test-harness-e2e.js | 26 |
| test-lib.js | 42 |
| test-markdown.js | 32 |
| test-ui2.js | 80 |
| **合计** | **230** |
