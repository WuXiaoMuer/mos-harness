# OpenCode 免费模型接入

opencode 自带一批免费模型，额度独立于 OpenRouter、智谱等，**不需要自备 Key**。
MOS 通过本机 `opencode run` 调用它们，自动进「免费额度池」参与调度。

## 一、为什么走 CLI 而不是 HTTP

实测结论：

| 尝试 | 结果 |
|---|---|
| 直连 `https://opencode.ai/inference/openai/v1/chat/completions` | **429** `FreeUsageLimitError`：<br>"Free models work in OpenCode" |
| `opencode serve` 的 `/v1/chat/completions` | 返回 **HTML 页面**，没有 OpenAI 兼容层 |
| `opencode serve` 的 `/api/session/*` | 报 `SQLiteError: no such table: session_input`（1.19.6 的 schema 缺陷） |
| `opencode run --format json` | **可用**，正常返回内容和工具结果 |

所以适配器走 `opencode run`，把它的 JSON 事件流翻译成 MOS 的统一格式。

## 二、安装

```bash
npm i -g opencode-ai
opencode --version        # 应输出版本号
opencode models           # 确认能看到 opencode/* 模型
```

Windows 下二进制在：
```
%APPDATA%\npm\node_modules\opencode-ai\bin\opencode.exe
```

Linux/macOS 自动探测 `/usr/local/bin/opencode`、`~/.local/bin/opencode`、`~/.bun/bin/opencode`。

也可以用 `OPENCODE_BIN` 环境变量指定路径。

## 三、一键导入

网页 →「模型」→ 添加 → 点 **🆓 OpenCode 免费**：

1. 自动探测本机是否装了 opencode
2. 列出所有免费模型（`*free*` 和 `big-pickle`）
3. 确认后全部导入，自动标记 `free: true`

也可以直接调 API：

```bash
curl http://127.0.0.1:8787/api/opencode/status
curl -X POST http://127.0.0.1:8787/api/opencode/import
```

## 四、免费模型清单

实测可用的（2026-12）：

| 模型 | 延迟 | 成本 |
|---|---|---|
| `opencode/nemotron-3.5-lightning-free` | ~4.0s | 0 |
| `opencode/deepseek-v4.1-flash-free` | ~4.8s | 0 |
| `opencode/flint-v1.1-free` | ~4.9s | 0 |
| `opencode/big-pickle` | ~5.5s | 0 |
| `opencode/hy4-flash-free` | ~7.0s | 0 |
| `opencode/mimo-v2.6-flash-free` | ~7.1s | 0 |

另外还有 `iceman-free`、`muse-ember-1.1-free`、`nemotron-3.5-super-vl-free`、
`seaglass-alpha-free`、`subq-savant-1.4-free`、`tidepool-alpha-free`、`tinsel-alpha-free` 等。

**成本全部为 0**，`usage.cost === 0`。

## 五、工具调用

opencode 自己会执行工具（读文件、跑命令），返回的是**执行结果**，
这和 MOS「模型给出 tool_call、由 MOS 执行」的模型不同。

适配器的处理：

- `tool_use` 事件带 `state.status === 'completed'` 时，把 `state.output` 作为结果收集
- 结果以 `<tool 名字>...</tool>` 形式并入回复内容
- **不**返回 `toolCalls` 给上层，避免 MOS 重复执行一次

实测：

```
{"type":"tool_use","part":{"tool":"read","state":{"status":"completed","input":{"filePath":"hello.txt"}}}}
→ 成功读到文件内容
```

## 六、协议实现

`lib/opencode.js`：

```js
callOpencode(cfg, messages, signal, handlers)
```

事件映射：

| opencode 事件 | MOS 回调 |
|---|---|
| `{"type":"text","part":{"text"}}` | `handlers.onDelta(text)` |
| `{"type":"reasoning","part":{"text"}}` | `handlers.onReasoning(text)` |
| `{"type":"tool_use","part":{...}}` | 收集为 toolCalls（含结果） |
| `{"type":"step_finish","part":{"tokens","cost"}}` | `usage` |
| `{"type":"error"}` | throw |

其他能力：

- **超时**：`cfg.timeoutMs`，默认 180s
- **取消**：支持 `AbortSignal`，立即 kill 子进程
- **prompt 压缩**：`opencode run` 只收一条消息，所以把历史压成
  `[用户] ... [助手] ... 当前问题：...` 的形式
- **会话复用**：返回 `sessionId`，可用于 `--session` 续聊

## 七、配置字段

```json
{
  "name": "OpenCode · big-pickle",
  "baseUrl": "opencode",
  "apiKey": "",
  "model": "opencode/big-pickle",
  "protocol": "opencode",
  "free": true,
  "timeoutMs": 180000,
  "contextBudget": 32000
}
```

`baseUrl` 填 `opencode` 只是标识，不会发起 HTTP 请求。
`apiKey` 留空——`opencode` 协议不校验 Key。

## 八、和免费池的配合

导入的模型自动进「免费额度池」：

- `available()` 对 `opencode` 协议**不要求 apiKey**
- 成功率、延迟、429/402 冷却逻辑和其他通道一致
- 实测：`OpenCode · big-pickle: 成功 2 次, 延迟 7702ms`

这样 opencode 的免费额度、OpenRouter 的每天 50 次、智谱的 Flash 额度
可以放在一个池子里轮转，任何一家限流都不影响整体可用性。

## 九、限制

- **必须本机安装 opencode**。服务器上要用的话，得在服务器装
  `npm i -g opencode-ai`（需要 Node ≥ 18 和约 200MB 磁盘）
- 免费模型有额度，具体上限 opencode 未公开，用完后报
  `FreeUsageLimitError`，池子会冷却该通道
- 延迟 4-7 秒，比付费通道慢
- `opencode serve` 的 HTTP API 在 1.19.6 有 schema bug，不要用那条路

## 十、测试

```bash
node test/unit/test-opencode.js
```

20 项，覆盖：

- 二进制探测（路径解析、available）
- prompt 压缩（单条/多条/数组 content/多段合并/空输入）
- 真实调用（内容、流式回调、usage、成本为 0、sessionId）
- 超时抛错、AbortSignal 取消
- 模型列表格式与免费模型识别
