# 爱发电对接 · PRO 授权

通过爱发电接收赞助，付款后自动为赞助者开通 PRO。

**webhook 是主通道**（已验证可用）；API 对账是辅助（补单用）。

---

## 一、配置

在 `.env` 中：

```bash
# 爱发电开发者页面获取
AFDIAN_USER_ID=你的用户ID
AFDIAN_TOKEN=你的API Token

# 可选：webhook 来源校验（自定义一串随机字符）
AFDIAN_WEBHOOK_TOKEN=

# 可选：API 域名（默认 afdian.com；afdian.net 在部分网络被重置）
# AFDIAN_API_BASE=https://afdian.com/api/open
```

改完重启 MOS。

---

## 二、配置 Webhook（推荐）

1. 后台 → **赞助授权**，页面上直接显示完整 URL，点「复制」：

   ```
   https://你的域名/api/afdian/webhook
   ```

2. 爱发电 → 开发者 → **Webhook URL** 填入该地址 → 保存
3. 点 **发送测试**，爱发电会立即发一条测试数据

本服务会返回：

```json
{"ec":200,"em":"ok"}
```

爱发电只检查 `ec === 200`，所以这是成功的标志。

### 本机调试需要穿透

爱发电服务器访问不到 `127.0.0.1`。两种办法：

- **部署到有公网 IP 的服务器**（推荐）
- **内网穿透**：frp / ngrok / cloudflared，把本机 8787 映射出去，用穿透后的地址

---

## 三、授权逻辑

| 订单 status | 含义 | 行为 |
|---|---|---|
| 1 | 未支付 | 只记录，不授权 |
| **2** | **已支付** | **授予** |
| 3 | 已退款 | 只记录，不授权 |
| 4 | 已关闭 | 只记录，不授权 |

### 时长计算

优先用 `month` 字段；没有则按金额换算（默认 5 元/月）。

### 续费累加

以「当前到期时间」为起点延长，不是从现在算。所以提前续费不会浪费。

### 幂等

同一 `out_trade_no` 只处理一次，爱发电重试不会重复授权。

---

## 四、数据

| 文件 | 内容 |
|---|---|
| `data/pro-licenses.json` | `{ [爱发电用户ID]: { until, orders, since } }` |
| `data/afdian-orders.json` | 所有订单记录（含状态），用于对账与排查 |

两个文件都在 `data/` 下，已被 gitignore。

**token 和 user_id 只从环境变量读，不落盘。**

---

## 五、API

```bash
# 状态（含授权列表）
GET /api/afdian/status

# 查某人是否 PRO
GET /api/afdian/check?userId=xxx

# 从爱发电拉取历史订单对账（补 webhook 漏掉的）
POST /api/afdian/sync

# 手动开通 / 撤销（后台也可操作）
POST /api/afdian/grant   {"userId":"xxx","months":1}
POST /api/afdian/revoke  {"userId":"xxx"}

# webhook 接收端点（爱发电调用）
POST /api/afdian/webhook
```

---

## 六、已知问题：API 签名校验

`POST /api/afdian/sync` 目前返回 `sign validation failed`。

已排查：
- 爱发电返回的 `debug.kv_string` 是 `params{...}ts{ts}user_id{uid}`（不含 token）
- 按文档 `sha256(token + kv_string)` 计算，仍不通过
- 尝试过 token 前缀/后缀、不同拼接顺序，均失败

**不影响 PRO 解锁**——webhook 通道完全正常，订单到达即授权。
API 只是"主动补单"的辅助能力，可以暂不使用。

如果要排查，重点看：`AFDIAN_TOKEN` 是否为**「API Key」**而非「Webhook Token」——
爱发电开发者页面有两个不同的值，容易混淆。

---

## 七、PRO 能解锁什么

配置在 `settings.monetize.pro.features`，默认示例：
- 并行子智能体
- 检查点回滚
- 外部工具插件

实际功能拦截需要按需接入（当前 PRO 只做授权记录，具体功能门禁由业务代码决定）。
