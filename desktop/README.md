# 火火短剧 — 桌面端（本地 + 远程双模式）

## 模式

| 模式 | 说明 |
|------|------|
| **本地（默认）** | 启动内嵌 Node，运行编译后的 workbench-server；SQLite 数据在用户目录；**优先用系统 FFmpeg**，没有再回退到安装包内嵌 |

| **远程** | 不启本地进程，打开配置的控制台 URL（默认 seeddrama.com） |

菜单：**模式 → 本地（SQLite） / 远程 URL**

## 与本地网页版为何不一样

桌面**本地模式**与仓库里 `npm run dev` 起的网页工作台**默认不是同一套运行时/数据**，项目列表、账号、界面版本对不上是预期行为：

| | 本地网页（workbench + workbench-server） | Desktop 本地模式 |
|--|--|--|
| 前端 | Nuxt 开发服（约 `:28555`），跟当前源码热更新 | `prepare:runtime` / 安装包里的 **generate 静态产物**（改 UI 后需重跑 prepare 或重打包才更新） |
| 后端 | 本机 `workbench-server` 开发进程（约 `:18555`），读仓库 `.env` | 内嵌 Node 跑 **编译后的 dist**，环境写死 SQLite |
| 数据库 | 常见为仓库 `workbench-data/`，也可按 `.env` 用 MySQL | 用户目录下独立 SQLite（见下表），**不共享**网页库 |
| 账号 | 网页里你自己的用户 | 默认 `admin` / `admin123`（见下） |

若菜单选的是 **远程**，打开的是配置的控制台 URL，更不是本机网页。

要对齐数据：需自行指向同一库，或把网页侧库迁到桌面 `workbench-data`。要对齐界面：桌面侧重新 `npm run prepare:runtime`（或打新安装包）。

数据目录（升级不丢）：

- Windows: `%APPDATA%/huohuo-drama-desktop/workbench-data/`
- macOS: `~/Library/Application Support/huohuo-drama-desktop/workbench-data/`
- Linux: `~/.config/huohuo-drama-desktop/workbench-data/`

设置文件：同目录上级的 `desktop-settings.json`（`mode` / `remoteUrl`）。

### 本地模式登录

本地 SQLite **独立于**线上账号与网页开发库。首次启动会自动创建管理员：

| 字段 | 默认值 |
|------|--------|
| 用户名 | `admin` |
| 密码 | `admin123` |

可用环境变量覆盖：`BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD`（启动前设置；已存在同名用户时不会改密码，除非再设 `BOOTSTRAP_ADMIN_OVERWRITE=true`）。

**不**修改 `workbench` / `workbench-server` 源码；安装包内为编译产物。

## 开发

```bash
cd desktop
npm ci

# 可选：打完整本地 runtime（耗时：generate + tsc + Node/FFmpeg）
npm run prepare:runtime

npm run dev
```

Node 内嵌包优先从 `nodejs.org` 拉取；失败时回退 `npmmirror`（可用 `HUOHUO_NODE_DIST_BASE` 指定首选源）。

未执行 `prepare:runtime` 时，开发态会尝试用**仓库根**作为 runtime（需本机已能跑 server，且 PATH 有 node；FFmpeg 可选）。完整本地体验请先 `prepare:runtime`。

## 打安装包

须在对应 OS 上打包（不可交叉编译 mac）：

```powershell
cd desktop
npm ci
npm run dist:win    # Windows
# npm run dist:mac / dist:linux
```

`dist:*` 会先跑 `prepare:runtime`，再 electron-builder。产物：`desktop/release/`。

### CI

[`.github/workflows/release.yml`](../.github/workflows/release.yml) 在各桌面 job 中构建 runtime 并打包。

## 自定义远程地址

```powershell
$env:HUOHUO_CONSOLE_URL="https://your-domain.com/console/login"
npm run dev
```

或编辑 `desktop-settings.json` 的 `remoteUrl`。

## 行为说明

- 仅 **同站点** origin 的链接在窗口内打开；其它 http(s) 用系统浏览器
- 单实例；退出时结束本地 Node 子进程
- 本地日志：`userData/logs/local-server.log`
- FFmpeg：启动时检测 PATH；已安装则直接用系统版。本地 `prepare:runtime` 若检测到系统 FFmpeg 会跳过内嵌；GitHub Actions 仍会内嵌一份，给没有 FFmpeg 的用户兜底
- 静态资源：`prepare:runtime` 会把 Nuxt 产物镜像到 `workbench/dist/console/`，以匹配 `/console/_nuxt/...`（桌面无 nginx 改写，否则 JS 会被回落成 HTML 导致白屏）
- Windows 安装：辅助安装向导仍会显示目录页，但会预填上次安装路径（注册表 `InstallLocation`）；完全卸载后再装则需重新选择
- Windows 解压 Node 运行时：`prepare-runtime` 优先用系统 `tar` 解 zip（避免 PowerShell 7 `Expand-Archive` 在 CI 上过载报错）
- 应用图标：`desktop/build/icon.ico`（含 256 供 electron-builder）与 `icon-win-rcedit.ico`（16–64 BMP，打包后写入 exe；PNG 压缩的 256 层会让 rcedit 写失败）。源图 `workbench/app/assets/huohuo-logo.png`，浅色底。CI/本机若无 electron-builder 的 winCodeSign 缓存，`afterPack` 会自动下载 `rcedit-x64.exe` 到 `desktop/.cache/rcedit/`。改 logo 后需重生成这两个 ico 再 `npm run dist:win`
