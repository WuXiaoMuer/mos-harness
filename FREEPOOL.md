# 免费额度池

免费模型的额度都很紧，单靠一个源必然中途被限流。这里把所有通道放进一个池子，
按健康度调度：谁还有余量、谁更快、谁没在冷却，就先用谁。

## 一、为什么需要它

实测（2026-12）：

| 来源 | 免费额度 | 实际表现 |
|---|---|---|
| OpenRouter `:free` | **每天 50 次** | 用完后全部 429，`free_model_daily_requests: used 55 / limit 50` |
| 智谱 GLM-Flash | 间歇性限流 | 时好时坏，429 随机出现 |
| Gemini 免费档 | 每分钟 + 每天限额 | 部分地区需要代理 |
| MOSS 官方 nex-n2.6 | 限时免费 | 额度耗尽返回 402 |

结论：**任何单一免费源都撑不住连续使用**。但把 5~10 个源放进池子，
零散额度拼起来就能维持基本连续的通道。

## 二、调度逻辑

每个通道维护一份健康记录：

```js
{
  success, fail, r429, r402,       // 计数
  consecutiveFails,                // 连败次数
  cooldownUntil,                   // 冷却到期时间
  breakerUntil,                    // 熔断到期时间
  avgLatencyMs,                    // 指数滑动平均延迟
  dayCalls, dayTokens,             // 当日用量
  lastError,
}
```

打分公式：

```
score = 成功率(贝叶斯收缩) × 1.0
      + 延迟分 × 0.3
      + 额度分 × 1.5
      - 连败 × 0.2
```

优先级：**剩余额度 > 成功率 > 延迟**。

- 额度是硬约束，用完就彻底没得用，所以权重最高
- 成功率做贝叶斯收缩（先验 0.75、先验权重 2），只成功过 1 次的通道
  不该压过成功 40 次的；全新通道也不会被老通道永久挤死
- 延迟只影响体验，权重最低

## 三、错误处理

| 状态码 | 含义 | 处理 |
|---|---|---|
| 429 | 限流 | 指数退避：1min → 2min → 4min … 上限 30min |
| 402 | 余额不足 | 冷却 6 小时（等跨天重置） |
| 401/403 | Key 无效 | 冷却 1 小时 |
| 5xx / 网络 | 上游故障 | 冷却 30s × 连败次数，上限 5min |
| 连续失败 4 次 | — | 熔断 10 分钟，踢出池子 |

冷却中的通道不会被选中，但仍然显示在后台页面上，可以手动重置。

## 四、怎么用

### 1. 添加免费通道

「模型」→ 添加，选带 🆓 的预设：

- **OpenRouter 免费** —— 每天 50 次，5 个免费模型可选
- **智谱 GLM 免费** —— `glm-4.7-flash`
- **Gemini 免费档** —— `gemini-flash-latest`

选中预设后 `free` 标记和日预算会自动带上，保存即进池。

### 2. 查看池子

后台 →「免费额度池」：

- 通道总数 / 当前可用 / 冷却中 / 熔断中
- 当前最优通道
- 每个通道的评分、延迟、今日调用数、429/402 次数、最近错误
- 单通道「重置」按钮

### 3. 调参数

| 参数 | 默认 | 说明 |
|---|---|---|
| 429 基础冷却 | 60s | 被限流后等多久，之后按倍数递增 |
| 冷却上限 | 1800s | 指数退避最多等这么久 |
| 熔断阈值 | 4 次 | 连续失败几次踢出池子 |
| 熔断时长 | 600s | 踢出后多久放回来 |

## 五、自动切换

对话时如果主通道失败，会依次：

1. 记录失败到池子（触发冷却/熔断）
2. 从池子里挑评分最高的可用通道
3. 切换并重试，最多 3 次
4. 前端收到 `auto_switch` 事件，显示切换链路

实测日志：

```
Nex-N2.6 · 免费多模态 -> MOSS-VL-1.0 · 免费视觉 (no_credit)
```

池子状态同步更新：`Nex-N2.6` 标记 `402×1`，冷却 21597s，可用数 8 → 7。

## 六、API

```bash
# 池子状态
curl http://127.0.0.1:8787/api/freepool

# 重置全部
curl -X POST http://127.0.0.1:8787/api/freepool/reset \
  -H 'Content-Type: application/json' -d '{}'

# 重置单个通道
curl -X POST http://127.0.0.1:8787/api/freepool/reset \
  -H 'Content-Type: application/json' \
  -d '{"key":"https://openrouter.ai/api|nvidia/nemotron-3.5-lightning:free"}'

# 调整参数（毫秒）
curl -X PUT http://127.0.0.1:8787/api/freepool/config \
  -H 'Content-Type: application/json' \
  -d '{"cooldown429Ms":60000,"breakerFails":4}'
```

## 七、数据落盘

`data/freepool.json`，3 秒防抖写入：

```json
{
  "channels": {
    "https://openrouter.ai/api|xxx:free": {
      "success": 12, "fail": 3, "r429": 2, "cooldownUntil": 0,
      "avgLatencyMs": 1200, "dayCalls": 15, "dayKey": "2026-12-10"
    }
  },
  "config": { "cooldown429Ms": 60000 }
}
```

跨天自动清零 `dayCalls`、`dayTokens`、`r402`，并解除冷却和熔断 ——
上游额度是每天重置的，本地状态必须跟着重置。

## 八、安全

- 池子数据只存健康度计数，**不存 API Key**（Key 在 `configs.json`）
- 后台页面需要登录（多用户模式）或本机访问（单机模式）
- 重置接口需要管理员权限
- 不会因为某个通道 429 就整轮对话失败 —— 有降级路径

## 九、测试

```bash
node test/unit/test-freepool.js       # 43 项：打分/冷却/熔断/额度/落盘
node test/unit/test-freepool-e2e.js   # 17 项：真实切换场景
```

覆盖：429 指数退避、402 长冷却、401 踢出、连败熔断、额度感知排序、
慢通道让位、全池不可用时返回 null、跨天重置、对象/key 双签名。
