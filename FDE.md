# FDE 交付 · 解决方案包

把一套「Agent 预设 + 知识库 + 工具权限 + 运行参数」打成一个 `.moss` 文件，
对方拿到后一条命令部署，不需要理解内部结构。

这是 MOS 面向交付（Forward Deployed Engineer）场景的形态：
**你做好一个能用的 AI 助手，交付给对方的是一个文件。**

---

## 一、交付方：导出一个包

### 方式 A：后台界面

后台 → Agent 预设 → 找到预设 → 「导出」。

勾选「包含知识库」会把预设绑定的文档一起打包；勾选「签名」会用
`MOSS_PACK_SECRET` 环境变量做 HMAC 签名，对方导入时可校验来源。

### 方式 B：命令行

```bash
curl -o my-agent.moss "http://127.0.0.1:8787/api/agents/agent_xxx/export?kb=1&sign=1"
```

### 包的结构

```json
{
  "format": "moss-agent-pack",
  "version": 2,
  "exportedAt": "2026-12-10T...",
  "requires": {
    "minVersion": "1.6.0",
    "features": ["tools:whitelist", "kb-binding", "temperature"]
  },
  "agent": {
    "name": "代码审查员",
    "avatar": "⌨",
    "role": "资深代码审查",
    "systemPrompt": "...",
    "tools": ["fs_read", "fs_list", "fs_search"],
    "maxSteps": 10,
    "temperature": 0.2
  },
  "description": "按严重程度分组的代码审查...",
  "tags": ["code", "review"],
  "knowledge": [
    { "name": "审查清单.md", "type": "md", "text": "..." }
  ],
  "signature": "..."
}
```

| 字段 | 作用 |
|---|---|
| `requires.minVersion` | 对方 MOS 低于这个版本时拒绝导入，并说明原因 |
| `requires.features` | 包用到的能力；对方不认识的特性的只警告，不失败 |
| `agent.tools` | 工具白名单；`null` = 跟随全局权限 |
| `knowledge` | 文档正文（不是引用），保证包自包含 |
| `signature` | 可选，HMAC-SHA256 |

---

## 二、接收方：一键部署

### 前提

- Node.js ≥ 18
- 有 MOS 目录（含 `server.js`）

### 部署

```bash
node moss-deploy.js 你的包.moss
```

它会：

1. **校验包** — 格式、版本兼容、签名
2. **检查环境** — Node 版本、是否在 MOS 目录
3. **备份** — 把现有 `data/agents.json` 备份到 `data/.deploy-backup/`
4. **导入** — 预设写入 `agents.json`，知识库文档入库（同名同长度自动复用，不重复）
5. **设为当前** — 导入的预设直接生效
6. **提示下一步** — 缺 Key 就告诉你怎么填；有 Key 就问是否现在启动

### 参数

| 参数 | 作用 |
|---|---|
| `--yes` / `-y` | 全部用默认值，不交互（适合脚本 / CI） |
| `--no-open` | 不自动打开浏览器 |
| `--no-start` | 不自动启动服务，只部署 |
| `--port 8080` | 指定端口 |

### 失败可回滚

导入失败时脚本会打印备份路径，直接复制回去即可：

```bash
copy data\.deploy-backup\agents-2026-12-10T....json data\agents.json
```

---

## 三、版本兼容规则

| 情况 | 行为 |
|---|---|
| 包格式比本机新（`version` > 2） | **拒绝**，提示升级 MOS |
| `requires.minVersion` 高于本机 | **拒绝**，说明需要的版本 |
| 跨大版本（如 1.x 包导入 2.x） | **允许**，但警告行为可能有差异 |
| 包里有不认识的 feature | **允许**，忽略未知特性并提示 |

设计取舍：只在「结构不认识」和「明确要求更高版本」时拒绝，
其余情况允许导入并说明风险——交付场景里，能跑起来比完美匹配更重要。

---

## 四、示例包

`examples/` 下三个可直接部署的样板：

| 文件 | 场景 | 工具 | 知识库 |
|---|---|---|---|
| `code-reviewer.moss` | 代码审查 | 只读文件 | 审查清单 |
| `doc-writer.moss` | 技术文档 | 读 + 写 | 文档风格指南 |
| `data-analyst.moss` | 数据分析 | 读 + 写 + 命令 | 分析规范 |

```bash
node moss-deploy.js examples/code-reviewer.moss
```

重新生成（改了内容后）：

```bash
node build/make-examples.js
```

---

## 五、做一个好包的要点

1. **系统提示要具体**。不要写「你是专业的助手」，写清楚工作步骤、
   什么情况下不确定、产出放在哪。
2. **工具白名单收窄**。审查类只给读权限；写文档才给写权限。
   权限越窄，对方越敢用。
3. **知识库放判断依据**，不是放资料。审查清单、风格指南、分析规范
   这类「怎么做」比「是什么」有用得多。
4. **`maxSteps` 给够**。8 步经常不够走完「读文件 → 分析 → 写结果」。
5. **签名**。对外交付建议开，对方能确认包没被改过。

---

## 六、API

```bash
# 导出（带知识库 + 签名）
GET /api/agents/{id}/export?kb=1&sign=1

# 导入（body 是包本身）
POST /api/agents/import

# 检查兼容性（不导入，只看能不能导）
# 导入失败时错误信息里已包含原因
```
