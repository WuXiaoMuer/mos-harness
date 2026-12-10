# ChatAnywhere 网关

免费 Key 可用的 OpenAI 兼容中转站，模型多、价格低。实测结论如下。

## 一、域名选择

| 域名 | 状态 |
|---|---|
| `https://api.chatanywhere.tech` | ✅ **可用**，延迟 1.06s |
| `https://api.chatanywhere.org` | ❌ 完全不通，30s 连接超时 |

**只用 `.tech`。**

## 二、最便宜的可用模型

你列表里的 `deepseek-chat` **已经失效** —— 请求会挂住不返回，直到超时（实测 45s / 60s / 90s 全超时）。
服务端不报错，就是一直等，很容易误判成网络问题。

实测各模型（2026-12）：

| 模型 | 状态 | 延迟 | 价格（输入/输出 CA per M） |
|---|---|---|---|
| **`deepseek-v4.1-flash`** | ✅ | **1.06s** | **1 / 4** ← 最便宜可用 |
| `deepseek-v4.1-flash-1017` | ✅ | 1.76s | 1 / 4 |
| `deepseek-v4-pro` | ✅ | 2.02s | 4.5 / 13.5 |
| `deepseek-v3.2` | ✅ | 4.76s | 1.2 / 1.8 |
| `deepseek-chat` | ❌ 超时 | — | 2 / 3 |
| `gpt-4o-mini` | ✅ | 4.51s | 0.75 / 3 |
| `gpt-4.1-mini` | ✅ | 0.95s | 1.6 / 6.4 |
| `gpt-5-nano` | ✅ | 1.54s | 0.35 / 2.8 |
| `gpt-5.4-nano` | ✅ | 1.16s | 1.4 / 8.75 |

**推荐 `deepseek-v4.1-flash`**：价格最低档（1/4），延迟 1s，中文好，工具调用正常。

`gpt-5-nano` 输入更便宜（0.35）但输出贵（2.8），适合短输入长输出的场景。

## 三、能力验证

| 能力 | 结果 |
|---|---|
| 基础对话 | ✅ |
| 流式输出 | ✅ SSE 正常分块 |
| **工具调用** | ✅ 返回 `get_weather {"city": "北京"}` |
| 中文 | ✅ |
| 多轮上下文 | ✅ 追问「我刚才让你回复什么」答对 |
| 连续 5 次调用 | ✅ 5/5 成功 |
| 并发 5 路 | ✅ 5/5 成功 |

## 四、接入方式

网页 →「模型」→ 添加 → 点 **💠 ChatAnywhere**：

- `baseUrl` 自动填 `https://api.chatanywhere.tech`
- 模型清单预置，默认 `deepseek-v4.1-flash`
- 填入你的 Key 即可

或者直接调 API：

```bash
curl -X POST http://127.0.0.1:8787/api/configs \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "ChatAnywhere · deepseek-v4.1-flash",
    "baseUrl": "https://api.chatanywhere.tech",
    "apiKey": "sk-你的key",
    "model": "deepseek-v4.1-flash",
    "protocol": "openai-chat",
    "maxTokens": 8192,
    "contextBudget": 32000,
    "free": true
  }'
```

## 五、MOS 端到端实测

```
添加配置 → 发消息 → 1298ms 返回「收到」
池子记录：成功 1 次，延迟 1269ms，评分 2.62
多轮追问：正确引用上文
```

## 六、注意事项

**1. `.org` 不要用**
DNS 能解析（101.71.106.135 等），但连接必超时。

**2. `deepseek-chat` 会挂住**
不是快速报错，是一直等到超时。如果发现某个模型特别慢，先怀疑它已下架。
你截图里也标了「该模型将于10月中旬下架」。

**3. 高峰时段涨价**
`deepseek-v4.1-flash` 周一至周五 09:00–12:00、14:00–18:00（Asia/Shanghai）
输入翻倍到 2、输出翻倍到 8。避开这两个时段更省。

**4. 没有余额查询接口**
`/v1/dashboard/billing/*` 和 `/v1/me` 都返回 404。要看余额得去官网后台。

**5. 免费 Key 有速率限制**
具体数值未公开。实测并发 5 路正常，再高没测。

## 七、和免费池的配合

配置时带 `free: true`，就会进「免费额度池」参与调度：

- ChatAnywhere 额度用尽时自动切到 opencode 免费模型
- opencode 限流时自动切回 ChatAnywhere
- 429/402 各自冷却，互不影响

## 八、测试

```bash
node test/unit/test-chatanywhere.js
```

19 项，覆盖预设存在性、域名选择（只用 .tech）、模型清单（含 v4.1-flash、
不含已失效的 deepseek-chat）、提示信息、与其他预设并存、后端协议支持。
