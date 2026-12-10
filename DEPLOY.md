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

日志：`/var/log/mos.log`、`/var/log/mos.err.log`。

## 四、目录

| 路径 | 内容 |
|---|---|
| `/opt/mos` | 程序本体 |
| `/opt/mos/data` | 数据（会话、账户、知识库、配置） |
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

```bash
# 本地改完后，传需要更新的文件
scp server.js tx-cloud:/opt/mos/server.js
scp -r lib tx-cloud:/opt/mos/
scp -r public tx-cloud:/opt/mos/

ssh tx-cloud "sudo systemctl restart mos"
```

改 `data/` 前先备份：

```bash
ssh tx-cloud "cp -a /opt/mos/data /opt/mos/data.bak-\$(date +%s)"
```

## 七、回滚

Caddy 配置备份在 `/etc/caddy/Caddyfile.bak-*`：

```bash
ssh tx-cloud "sudo cp /etc/caddy/Caddyfile.bak-<时间戳> /etc/caddy/Caddyfile && sudo systemctl restart caddy"
```

程序文件备份在 `/tmp/server.js.bak-*`、`/tmp/index.html.bak-*`、`/tmp/panels2.js.bak-*`。
