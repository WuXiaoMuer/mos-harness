# 服务器部署

MOS 已经跑在腾讯云 `49.235.135.53`，公网直接访问：

```
http://49.235.135.53/
```

## 一、访问方式

| 项 | 值 |
|---|---|
| 地址 | `http://49.235.135.53/` |
| 账号 | `admin` |
| 密码 | 服务器上 `~/.mos-owner-pass`（`ssh tx-cloud "cat ~/.mos-owner-pass"`） |
| 认证 | 多用户模式 + 图形验证码，登录和注册都必须填验证码 |
| 注册 | 仅邀请制，不开放注册 |

## 二、服务架构

```
公网 :80  ──>  Caddy  ──┬─ /afdian/*      -> 127.0.0.1:8091   爱发电 webhook
                        ├─ /afdian-test/* -> 127.0.0.1:8092   爱发电测试
                        ├─ /llbot/*       -> 127.0.0.1:3080   LLOneBot WebUI
                        ├─ /healthz       -> 200 ok
                        └─ /*             -> 127.0.0.1:8787   MOS 魔思
```

MOS 只监听 `127.0.0.1:8787`，不直接暴露端口，全部流量经 Caddy。

## 三、systemd 托管

`/etc/systemd/system/mos.service`：

```bash
sudo systemctl start mos      # 启动
sudo systemctl stop mos       # 停止
sudo systemctl restart mos    # 重启
sudo systemctl status mos     # 状态
sudo journalctl -u mos -f     # 实时日志
```

开机自启已开启（`systemctl is-enabled mos` → `enabled`）。

安全加固：`NoNewPrivileges`、`ProtectSystem=strict`、`ProtectHome=read-only`、
`PrivateTmp`、`RestrictSUIDSGID`、`MemoryMax=1200M`。

### Agent 工作区必须指到 data 下

`ProtectHome=read-only` 让服务进程写不了 `~`，而 Agent 默认工作区是
`~/MOS-Workspace`，结果是第一次让 Agent 列目录就报：

```
ENOENT: no such file or directory, scandir '/home/ubuntu/MOS-Workspace'
```

即使手工 `mkdir` 建好也没用——服务进程本身没有写权限。所以在 `.env` 里显式指定：

```bash
MOS_CHAT_WORKSPACE=/opt/mos/data/workspace
```

`data/` 已在 `ReadWritePaths` 白名单里，写权限没问题。

`server.js` 启动时会按 `MOS_CHAT_WORKSPACE` → `~/MOSS-Chat-Workspace` →
`~/MOS-Workspace` → `data/workspace` 依次尝试，每个候选都 `mkdir` +
`access(W_OK)` 验证真的可写才采用，所以漏配也不会崩，只是会落到
`data/workspace`。显式配了却不可用时会打一条 `[workspace] ... 已回退到 ...` 的 warn。

日志：`/var/log/mos.log`、`/var/log/mos.err.log`。

## 四、目录

| 路径 | 内容 |
|---|---|
| `/opt/mos` | 程序本体 |
| `/opt/mos/data` | 数据（会话、账户、知识库、配置） |
| `/opt/mos/data/workspace` | Agent 工作区（读写文件、产物都落这里） |
| `/opt/mos/data/plugins` | 插件目录 |
| `/opt/mos/data/tools` | AI 自造的工具 |
| `/opt/mos/.env` | 环境变量，权限 `600` |
| `/etc/caddy/Caddyfile` | 反代配置，改动后 **restart** 而非 reload |
| `/var/log/caddy/apex.log` | 访问日志 |

## 五、注意事项

**Caddy 必须 restart**：配置里 `admin off` 关掉了管理端点，`systemctl reload caddy`
会报 `dial tcp [::1]:2019: connection refused`。改完配置用：

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl restart caddy
```

**测试要带 Host 头**：Caddy 按 Host 匹配站点块，服务器上 `curl 127.0.0.1/`
不会命中该站点（返回空 200）。本地验证要带：

```bash
curl -H 'Host: 49.235.135.53' http://127.0.0.1/api/auth/status
```

## 六、更新代码

**用安全部署脚本，不要手工 scp 整个目录。**

手工 `scp -r .` 会把 `data/configs.json`（含 API Key）和 `.env`
（含各种 Token）一起传上去。2026-12 就出过一次这样的事故。

```bash
# 先干跑，看会传哪些文件
node build/safe-deploy.js --host tx-cloud --dest /opt/mos --dry-run

# 确认无误再真传
node build/safe-deploy.js --host tx-cloud --dest /opt/mos

# 重启
ssh tx-cloud "sudo systemctl restart mos"
```

脚本行为：

- **白名单**：只同步 `server.js`、`lib/`、`public/`、`build/`、`test/`、
  `docs/`、`examples/`、`package.json`、`assets.js`、`moss-deploy.js`
- **黑名单兜底**：`data/`、`.env*`、`*.log`、`*.key`、`*.pem`、
  `configs.json`、`users.json` 等一律跳过
- **密钥扫描**：同步前逐行扫 `sk-*`、`sk-or-v1-*`、`AQ.*`、智谱格式、
  `ghp_*`、`AKIA*`，发现就中止并指出文件与行号
- **不碰 data/**：服务器上已有的数据、账户、会话全部保留

只改个别文件时可以继续用 scp，但**只传明确的文件名**，不要传目录：

```bash
scp server.js tx-cloud:/opt/mos/server.js
scp lib/freepool.js tx-cloud:/opt/mos/lib/freepool.js
```

改 `data/` 前先备份：

```bash
ssh tx-cloud "cp -a /opt/mos/data /opt/mos/data.bak-\$(date +%s)"
```

## 六点五、服务器上不放密钥

服务器的 `.env` 只保留运行必需项（`PORT`、`HOST`、`MOSS_CHAT_RELEASE`、
`MOS_AGENT_MAX_CALLS`、`MOS_SANDBOX_MODE`、`MOS_CHAT_WORKSPACE`），
**不存任何模型 API Key**。

### 沙箱模式（`MOS_SANDBOX_MODE`）

插件和 AI 自造工具都跑在 `lib/sandbox.js` 里。三种模式：

| 值 | 行为 | 适用 |
|---|---|---|
| `strict`（默认） | 完全隔离，所有原语在沙箱 realm 内重建，只能通过显式授权的能力访问外部 | 对外部署 |
| `compat` | 额外给真实 `Buffer`（仍用 Proxy 封 constructor），兼容性更好，攻击面略大 | 内部可信插件 |
| `off` | 关闭沙箱，直接用宿主对象。**没有任何隔离** | 仅本地调试 |

不设 `MOS_SANDBOX_MODE` 时按 `strict` 跑。

无论哪种模式，`require` / `process` / `child_process` 都不可用；
`net` / `fs` / `shell` 能力必须显式声明权限才注入，
`fs` 只能访问工作区或插件自己的目录，`shell` 只对插件开放（自造工具不给）。

原因：

- 模型 Key 属于使用者，应该由使用者在「模型」页面自己添加，
  存在 `data/configs.json`，各账号隔离
- 服务器被入侵时，`.env` 是最容易被翻的地方
- 本地测试用的 Key 不该跟着部署跑

注意 `server.js` 有一条迁移逻辑：启动时会把 `.env` 里
`MOSS_API_KEY` / `MOYUHUT_API_KEY` 回填到对应 `baseUrl` 的空 Key 配置上。
所以**改完 `.env` 要顺手清一遍 `configs.json`**，否则重启后又被填回去。

检查服务器有没有残留密钥：

```bash
ssh tx-cloud "find /opt/mos -type f | grep -v node_modules | xargs grep -lE 'sk-[a-zA-Z0-9]{20,}'"
```

输出为空才算干净。

## 七、回滚

Caddy 配置备份在 `/etc/caddy/Caddyfile.bak-*`：

```bash
ssh tx-cloud "sudo cp /etc/caddy/Caddyfile.bak-<时间戳> /etc/caddy/Caddyfile && sudo systemctl restart caddy"
```

程序文件备份在 `/tmp/server.js.bak-*`、`/tmp/index.html.bak-*`、`/tmp/panels2.js.bak-*`。
