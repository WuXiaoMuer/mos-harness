# 编译成 exe / 跨平台可执行文件

用 **Bun 的 `--compile`** 把 `server.js` + 前端静态文件打包成单文件可执行程序。产物自带 Bun 运行时，用户机器上不需要装 Node.js。

## 为什么选 Bun

| 方案 | 单文件 | 内嵌静态文件 | 交叉编译 | 体积 |
|---|---|---|---|---|
| **Bun --compile** | ✅ | ✅ | ✅ 全平台 | ~110 MB |
| pkg | ✅ | ✅ 需配置 | ❌ 需对应平台 | ~50 MB |
| nexe | ✅ | 需配置 | ❌ | ~40 MB |
| Electron | ❌ 目录 | ✅ | ⚠️ | ~150 MB |

Bun 是唯一一个**单条命令就能交叉编译到 Linux / macOS / Windows** 的选项，所以选它。

## 前置

```bash
npm i -g bun        # 或 https://bun.sh
```

图标生成需要 Python + Pillow：

```bash
pip install pillow
python build/make_icons.py    # 生成 build/icons/ 下全部尺寸
```

## 本机构建

```bash
node build/build.js                # 构建当前平台
node build/build.js --all          # 构建全部 7 个目标
node build/build.js bun-linux-x64  # 构建指定目标
```

或走 npm 脚本：

```bash
npm run build        # 当前平台
npm run build:all    # 全部平台
```

产物在 `dist/`，同时生成 `SHA256SUMS.txt`。

## 支持的目标

| Target | 产物 | 说明 |
|---|---|---|
| `bun-windows-x64` | `mos-harness-win-x64.exe` | Windows 64 位 |
| `bun-windows-arm64` | `mos-harness-win-arm64.exe` | Windows ARM（骁龙本） |
| `bun-linux-x64` | `mos-harness-linux-x64` | Linux glibc |
| `bun-linux-arm64` | `mos-harness-linux-arm64` | Linux ARM（树莓派等） |
| `bun-linux-x64-musl` | `mos-harness-linux-x64-musl` | Alpine 等 musl 发行版 |
| `bun-darwin-x64` | `mos-harness-macos-x64` | Intel Mac |
| `bun-darwin-arm64` | `mos-harness-macos-arm64` | Apple Silicon |

## Windows 图标与版本信息

构建脚本会自动带上这些参数：

```
--windows-icon=build/icons/icon.ico
--windows-title=MOS 魔思
--windows-publisher=MOS 魔思
--windows-description=本地任务图智能体执行器
--windows-version=<package.json version>.0
--windows-hide-console
```

`--windows-hide-console` 让双击时不弹黑框。版本号取自 `package.json`。

验证：

```powershell
(Get-Item dist\mos-harness-win-x64.exe).VersionInfo
```

## 静态文件怎么内嵌的

这是唯一的坑，记一下。

`bun build --compile` **只会嵌入被 `import` 引用的文件**。纯 `fs.readFile('public/index.html')` 在打包后会失效 —— 文件根本不在 exe 里。

所以有 `assets.js`，显式声明每个资源：

```js
import indexHtml from './public/index.html' with { type: 'file' };
import appJs     from './public/app.js'     with { type: 'file' };
import styleCss  from './public/style.css'  with { type: 'file' };
import favicon   from './public/favicon.png' with { type: 'file' };
```

**第二个坑**：打包后 import 返回的不是原文件名，而是虚拟路径 `B:/~BUN/root/index-<hash>.html`，对应 `Bun.embeddedFiles` 里被改名成 `index-<hash>.html` 的 Blob。

按文件名查表会全部 miss。`assets.js` 的做法是：**按 import 顺序与 `Bun.embeddedFiles` 建立映射**，用 `B:/~BUN/root/` 前缀剥出 basename 去匹配。

```js
const ORDER = [['/index.html', indexHtml], ['/app.js', appJs], ...];
// 打包后：ref = "B:/~BUN/root/index-abc123.html"
//         base = "index-abc123.html" → 在 embeddedFiles 里找到同名 Blob
```

**第三个坑**：数据目录。打包后 `__dirname` 指向 Bun 的虚拟 FS，写不进去。`server.js` 用 `process.execPath` 的目录 + `/data`，也就是 exe 旁边。

可用环境变量覆盖：

```bash
MOSS_CHAT_DATA=D:\mydata mos-harness.exe
```

## 验证内嵌是否真的生效

把源码 `public/` 目录改名，然后跑 exe。如果页面还能开，说明真的自包含了：

```powershell
Rename-Item public public_bak
.\dist\mos-harness-win-x64.exe
# 浏览器打开 http://127.0.0.1:8787 能正常显示 → 内嵌成功
Rename-Item public_bak public
```

这个验证是必须的 —— 在源码目录里跑 exe 时，即使没内嵌成功也能读到磁盘文件，看起来一切正常。

## 端到端测试

```bash
node test.js                                    # 源码模式，21 项
node test-exe.js http://127.0.0.1:9993          # 编译后 exe，8 项
```

`test-exe.js` 会真实调用上游 API 验证对话、思维链、usage、图片识别、错误路径和持久化。

## GitHub Actions 交叉编译

`.github/workflows/build.yml` 已配好，在 GitHub 上跑，本地不用装任何工具链。

- **push tag `v*`** → 自动编译 7 个平台 + 发 Release
- **手动触发** → 只编译并上传 artifact
- **PR** → 只跑语法检查和冒烟测试

```bash
git tag v1.0.0
git push origin v1.0.0
```

Release 会带上 `SHA256SUMS.txt`。

首次构建约 5 分钟，7 个平台并行。

## 体积优化

110 MB 主要是 Bun 运行时。能减的手段有限：

- `--minify` 已开（只省几百 KB，运行时占大头）
- 去掉 `--sourcemap`（本来就没开）
- 只能换运行时（pkg / nexe），但会失去交叉编译能力

对桌面工具来说这个体积可以接受，Electron 起步就 150 MB。

## macOS 分发注意

未签名的 macOS 二进制会被 Gatekeeper 拦。用户需要：

```bash
xattr -dr com.apple.quarantine ./mos-harness-macos-arm64
```

要正经分发得配 Apple Developer 证书 + `codesign` + `notarytool`，CI 里加签名步骤。个人用不上。

## Linux 权限

```bash
chmod +x mos-harness-linux-x64
./mos-harness-linux-x64
```

## Android 说明

**Bun 不能直接编译出 Android APK。** 三个可行方向：

1. **Termux**（最省事）：装 Termux，`pkg install nodejs`，直接 `node server.js` 跑。本项目的零依赖设计正好适合 —— 不需要 `npm install` 任何东西。或者下 `bun-linux-arm64` 的产物在 Termux 里跑。
2. **网页版**：把服务部署到服务器，手机浏览器访问。前端是响应式的，手机可用（有汉堡菜单）。
3. **APK 封装**：用 Capacitor / Tauri Mobile 套个壳，内嵌 WebView 指向本地服务。工作量大，收益低。

真要做 APK 的话，第二条路最实际。
