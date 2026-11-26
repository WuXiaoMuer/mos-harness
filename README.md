# MOSS Chat

本地多配置 AI 对话工具。零依赖，单文件可执行。

内置 MOSS 官方「限时免费」模型配置，开箱即用；也可以接任意 OpenAI / Anthropic 兼容端点。

## 快速开始

### 方式一：直接跑可执行文件

从 [Releases](../../releases) 下载对应平台的单文件程序，双击运行，浏览器打开 http://127.0.0.1:8787

无需安装 Node.js。

### 方式二：源码运行

```bash
node server.js         # 启动
node server.js --open  # 启动并自动开浏览器
```

或双击 `start.bat`（Windows）。

改端口：`set PORT=9000 && node server.js`

## 内置配置

首次启动会自动创建以下配置。**API Key 从 `.env` 读取，源码里没有任何真实密钥。**

### MOSS 官方 · 限时免费，0 积分

| 配置 | 模型 | 说明 |
|---|---|---|
| Nex-N2.6 · 免费多模态 | `nex-n2.6` | 推理模型，文本/图片/视频 → 文本，支持函数调用 |
| MOSS-VL-1.0 · 免费视觉 | `moss-vl-1.0` | **纯视觉**，只接受带图请求，纯文本会 400 |
| MOSS-VL-Realtime-1.0 | `moss-vl-realtime-1.0` | WebSocket 实时视频，本工具不支持对话调用 |

API 地址 `https://api.mosi.cn`（是 `mosi` 不是 `moss`，`platform.moss.cn` 只是文档站）。

### 第三方中转

| 配置 | 模型 | 说明 |
|---|---|---|
| moyuhut · deepseek-flash | `deepseek-flash` | 实测首字约 2s，4 并发稳定 |
| moyuhut · glm-5.3-flash | `glm-5.3-flash` | 实测约 3.5s |
| moyuhut · hy4flash | `hy4flash` | 实测约 2.3s |

中转站速度快，但**模型身份存疑**（请求 `deepseek-flash` 会自称 ChatGPT），不要用于正式数据。

## 配置密钥

```bash
cp .env.example .env
# 编辑 .env 填入自己的 Key
```

```ini
MOSS_API_KEY=sk-your-moss-key-here
MOYUHUT_API_KEY=sk-your-moyuhut-key-here
```

`.env` 已被忽略。也可以在网页界面里直接填，会存到 `data/configs.json`（同样被忽略）。

**接口地址不必纠结 `/v1`**：`apiUrl()` 会自动规范化，填 `https://api.mosi.cn` 或 `https://api.mosi.cn/v1` 都能用，甚至贴完整端点也会被纠正。

## 功能

### 对话
- **多配置**：默认六个，可任意新建 / 编辑 / 删除 / 切换，每个会话记住自己用的配置
- **流式输出**：思维链单独折叠展示，正文逐字流式
- **图片输入**：点 📎 或直接粘贴，自动压缩到 1280px
- **并发控制**：每个配置独立限流，超出自动排队
- **三种协议**：OpenAI Chat / OpenAI Responses / Anthropic Messages

### 参数调节（侧栏「参数」）
| 参数 | 范围 | 说明 |
|---|---|---|
| temperature | 0–2 | 随机性，留空用上游默认 |
| top_p / top_k | 0–1 / 1–100 | 采样范围 |
| presence / frequency penalty | -2–2 | 话题新鲜度、重复抑制 |
| **思考强度** | none / low / medium / high | 映射到 `reasoning_effort` 和 `thinking.budget_tokens` |
| reasoning_budget | 自定义 | 直接指定思考预算 |
| max_tokens | 256–131072 | 输出上限 |

### 上下文管理（参数 →「上下文」）
- **token 预算**：超出自动丢弃较早历史，并在对话里提示「省略 N 条」
- **保留条数**：最近 N 条完整保留（含图片），更早的剥离图片和思维链
- 估算不依赖 tiktoken：中文按 1.5 token/字，英文按 4 字符/token，图片按 800 token/条

### 知识库（侧栏「知识库」）
- 拖拽上传 **PDF / DOCX / XLSX / PPTX / TXT / MD / CSV / HTML / 代码文件**
- 零依赖解析：DOCX 解 zip 取 document.xml，PDF 解 FlateDecode 抽文本流
- 自动切块（约 600 字/块，带重叠），BM25-lite 检索
- 对话时自动检索相关片段注入系统提示

### 长期记忆（侧栏「记忆」）
- 跨会话保留事实与偏好，关键词 + 权重 + 时间衰减（30 天半衰）召回
- 重复添加自动合并权重
- 可手动添加、删除、测试召回效果

### 工具链与权限（侧栏「权限」）
AI 直接操作硬件/文件的前提。**默认全部关闭，逐项白名单开启。**

| 工具 | 权限项 | 说明 |
|---|---|---|
| `fs_list` / `fs_read` / `fs_write` | 文件读/写 | 限制在工作目录内 |
| `fs_search` | 文件读 | 按内容搜索 |
| `shell_exec` | 命令执行 | 超时 + 输出上限 + 危险命令黑名单 |
| `net_fetch` | 网页抓取 | 可限定主机 |
| `sys_info` / `sys_processes` | 系统信息 | CPU/内存/进程 |

安全边界：
- 路径穿越（`../`）一律拒绝
- 危险命令黑名单（`rm -rf /`、fork bomb、`curl|sh` 等）
- 每次调用写入 `data/audit.log`，可在「审计日志」查看
- 可配置命令白名单模式

开启「参数 → 工具 → 允许模型调用工具」后，模型可自主多步调用（最多 5 轮），结果回传继续推理。

### 统计（侧栏「统计」）
- **输入 / 输出 / 缓存 / 思考** tokens 分项累计
- **缓存命中率**
- **首字延迟** TTFT 均值 / P50 / P90
- **输出速度** tok/s
- 按模型分组、最近请求耗时柱状图

### 配置导入导出（侧栏「导入导出」）
- 导出 JSON，**默认脱敏**（key 替换为 `__KEEP__`），可选含密钥
- 导入支持拖拽 / 粘贴，同名同源自动合并
- `__KEEP__` 会保留当前已有的 Key

## 编译

```bash
npm i -g bun
node build/build.js           # 当前平台
node build/build.js --all     # 全部 7 个平台
```

产物在 `dist/`，支持 Windows / Linux / macOS 的 x64 + ARM64 交叉编译。

带图标、版本信息、隐藏控制台窗口。详见 [BUILD.md](BUILD.md)。

## 已知行为

- **Nex-N2.6 是推理模型**，`max_tokens` 会被思维链吃掉。低于 2048 时可能正文为空。
- **MOSS-VL-1.0 不支持流式**（上游 `stream must be false`）。默认已设为非流式，`流式策略` 选「自动」也能回退。
- **上游真实并发上限是 3**，官方文档写 10，实测 4 个就 429。别调高。
- 同一会话的并发请求会串行排队（避免历史互相覆盖），不同会话才真正并行。

## 目录结构

```
moss-chat/
├── server.js             服务端（HTTP + SSE 代理 + 存储 + 限流 + 路由）
├── assets.js             静态资源内嵌声明（打包用）
├── lib/
│   ├── tools.js          工具链 + 权限 + 审计
│   ├── context.js        token 估算 + 上下文裁切
│   ├── memory.js         长期记忆 + 知识库（BM25-lite）
│   ├── stats.js          运行统计 + 参数规范化
│   └── docs.js           文档解析（PDF/DOCX/XLSX/PPTX/HTML）
├── public/
│   ├── index.html
│   ├── app.js            对话主逻辑
│   ├── panels.js         参数/统计/知识库/记忆/权限/导入导出面板
│   ├── style.css
│   ├── panels.css
│   └── favicon.png
├── test.js               端到端测试（21 项）
├── test-lib.js           lib 单元测试（42 项）
├── test-features.js      新能力集成测试（32 项）
├── test-ui.js            DOM 层 UI 测试（32 项）
├── test-exe.js           编译产物测试（8 项）
├── build/
│   ├── build.js          跨平台构建脚本
│   ├── make_icons.py     图标生成
│   └── icons/
├── .github/workflows/
│   └── build.yml         CI 交叉编译 + Release
└── data/                 运行时数据（已 gitignore）
    ├── configs.json      配置（含 Key）
    ├── permissions.json  权限
    ├── audit.log         工具调用审计
    ├── stats.json        统计
    ├── memory/           长期记忆
    ├── kb/               知识库索引
    └── chats/            会话
```

## 测试

服务跑起来后：

```bash
node test-lib.js       # 42 项：各 lib 模块单元测试
node test-features.js  # 32 项：参数/记忆/知识库/工具/统计/导入导出
node test-ui.js        # 32 项：DOM 渲染与面板交互（需 jsdom）
node test.js           # 21 项：基础对话端到端
node test-exe.js http://127.0.0.1:8787   # 8 项：编译产物
```

`test-ui.js` 需要 `npm i jsdom`（仅测试用，不影响主程序零依赖）。

## API

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/configs` | 配置列表 + 当前激活 |
| POST | `/api/configs` | 新建配置 |
| PUT | `/api/configs/:id` | 更新配置 |
| DELETE | `/api/configs/:id` | 删除配置 |
| POST | `/api/configs/:id/activate` | 切换激活 |
| POST | `/api/configs/:id/test` | 测试上游连通 |
| GET | `/api/chats` | 会话列表 |
| POST | `/api/chats` | 新建会话 |
| GET | `/api/chats/:id` | 会话详情 |
| PATCH | `/api/chats/:id` | 改标题 / 绑定配置 |
| DELETE | `/api/chats/:id` | 删除会话 |
| POST | `/api/chat` | **对话（SSE 流式）** |
| POST | `/api/upstream-models` | 拉取上游模型列表 |
| GET/POST | `/api/configs/export` `/import` | 配置导入导出 |
| GET | `/api/stats` · POST `/api/stats/reset` | 统计 |
| GET/PUT | `/api/permissions` | 权限读写 |
| GET | `/api/permissions/audit?n=200` | 审计日志 |
| GET | `/api/tools` · POST `/api/tools/call` | 工具列表与调用 |
| GET/POST | `/api/memory` · DELETE `/api/memory/:id` | 长期记忆 |
| POST | `/api/memory/recall` | 记忆召回测试 |
| GET/POST | `/api/kb` · DELETE `/api/kb/:id` | 知识库 |
| POST | `/api/kb/search` | 知识库检索 |
| POST | `/api/upload` | 图片 / 文档上传 |

`/api/chat` SSE 事件：

| 事件 | 说明 |
|---|---|
| `meta` / `title` | 开始、标题更新 |
| `queue` | 并发排队状态 |
| `context` | 上下文注入（`kind`: memory / kb / tools / truncated） |
| `delta` / `reasoning` | 正文 / 思维链增量 |
| `tool_round` / `tool_result` | 工具调用与结果 |
| `usage` / `metrics` | token 用量 / 耗时 |
| `error` / `done` | 错误 / 结束 |

## 安全提示

API Key 明文存在 `data/configs.json`。本工具是本地单机使用，默认只监听 `127.0.0.1`。

**工具链默认全部关闭。** 开启命令执行和文件写入前请确认：
- 工作目录已设为你允许 AI 触碰的范围
- 不要在含敏感凭证的目录下启用
- 审计日志在 `data/audit.log`

要对外暴露请自行加反向代理和鉴权，并设置 `HOST=0.0.0.0`。

## License

MIT
