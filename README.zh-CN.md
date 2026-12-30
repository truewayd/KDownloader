# KDownloader Monorepo

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="icons/kdownloader-logo.svg" width="112" alt="KDownloader Logo"><br>
      <strong>KDownloader</strong><br>
      Chrome MV3 创作者内容工具
    </td>
    <td align="center" width="50%">
      <img src="truedown/web/truedown-logo.svg" width="112" alt="TrueDown Logo"><br>
      <strong>TrueDown</strong><br>
      跨平台原生下载管理器
    </td>
  </tr>
</table>

本仓库包含两个独立开发、独立发布的项目。KDownloader 位于仓库根目录，TrueDown 位于 `truedown/`。

## KDownloader

KDownloader 是一个零运行时依赖的 Chrome Manifest V3 扩展，用于发现、收集和下载创作者内容。

### 主要功能

- 支持 Kemono、Coomer、Pawchive、Cum.st 和 CoomerFans 的帖子与创作者下载，Kemono 和 Coomer 还支持收藏页标记。
- Cum.st 可从弹窗搜索，也可将 `https://cum.st/creators/<服务>/<用户ID>` 粘贴到 Creator Fetch，选择增量、全量或仅导出外链（最多 10,000 帖）。整页下载按页面上该创作者的帖子卡片收集。与 Coomer 的同一帖子共用下载历史。监控和私信导出仅限 Pawchive。
- 提供增量下载、全量抓取、外链导出和 Pawchive 私信导出等 Creator Fetch 模式。
- 下载历史支持分页导出。本地文件导入和 Gist 下载只补充新记录。来源、平台、创作者和帖子 ID 相同时保留本地记录，合并后显示新增和跳过的条数。文件内部有重复记录时，整次导入失败，原有历史不变。
- 支持关注 Pawchive 创作者，并可手动或定时检查更新。
- 可向仅限本机回环地址的 AB 兼容后端或 Gopeed 分发任务；全部失败后才会提供明确确认的 Chrome 下载回退。
- 支持不过滤、工程分组和自定义后缀三种站点文件过滤模式；可从 TrueDown 读取 MEGA、Dropbox、Google Drive 共用的目录展开过滤器，不再反向覆盖 TrueDown。另支持外链过滤、创作者搜索缓存和可选的 GitHub Gist 同步。
- 后端密钥与 Gist 密钥仅保存在扩展本地存储中。

### 下载历史同步

从 KDownloader 3.11 起，在高级设置的「本机同步方式」中选择**关闭**、**GitHub Gist** 或 **Relay**，选择后立即在本机生效。切换已连接的 Relay 前请先断开。旧版如果两种方式都已开启，优先保留已连接的 Relay。

| 方式 | 使用方法 | 服务器保存的内容 |
| --- | --- | --- |
| GitHub Gist | 在设置或弹窗中手动上传、下载。首次上传可留空 ID，后续上传会覆盖该快照。 | 明文历史 |
| [Relay](#relay) | 连接时、下载后及每隔 5 分钟自动补充缺失的帖子。 | 加密记录和不透明的帖子标识 |

连接 Relay 后，弹窗会显示上次同步时间、待上传条数和下次重试时间。点击「立即同步」可以手动检查，连接需要调整时可直接打开同步设置。设置页和弹窗都会显示 Gist 当前步骤或 Relay 已处理条数。云端总量未知时显示已接收条数。导入时保留本机已有记录，文件导出为明文。

### Relay

任何实现 [Relay v3 API](sync-worker/API.md) 的 HTTPS 服务都可以同步 KDownloader 历史。在「高级设置 → 下载历史云同步 → Relay」中粘贴本机的 `kdr-` 导入码，核对显示的 Relay 地址，再点击「连接并同步」。扩展会自动附加 `/v3/history`。

**更新 Relay v3** 时只需部署新版 Worker 代码，沿用原有的 D1 数据库、绑定、密钥和设备配置。新版参考服务在一次事务中完成上传和下一页读取。

**从 Relay v2 迁移** 时，请把所有设备更新到 KDownloader 4.0 或更高版本。备份 D1，按 [部署说明](sync-worker/SETUP.txt) 运行一次 [v2 迁移脚本](sync-worker/migrate-v3.sql)，复用原数据库和机密部署 v3。原设备令牌、恢复密钥和导入码继续有效。

KDownloader 在本地增量维护 256 个身份分组的摘要，并在每次完整同步后保存检查点。重连同一 Relay 时，如果两端都没变化，只需一次认证探测。检查点有效时，下一次请求会同时上传离线新增的帖子、拉取远端新增记录，数据较多时继续分页。两端新增同一帖子时，Relay 只保存首份密文，各设备保留本地状态。无法复用检查点且两端都有历史时，再按分组摘要查缺。

断开连接会清除设备令牌和派生密钥，保留本地索引、检查点和离线新增记录。清空历史、更换 Relay 地址、数据仓库标识或密钥时，旧索引失效。升级后首次同步需要建立索引，可能多花一些时间。已使用 Relay v3 的服务端无需变更。

导入码包含 Relay 地址、设备令牌和共用恢复密钥，**请像密码一样妥善保管**。校验值可以发现复制错误，无法加密导入码或验证服务方身份。每台设备使用不同的导入码，便于单独撤销。扩展在本机解析导入码，认证时只向 Relay 发送设备令牌。

已有三项凭据时，可选择「手动填写」。连接前可点击「复制本机导入码」自行备份。已连接的设备无法反向导出原始恢复密钥。

#### 在 Cloudflare 一键部署参考实现

[![部署到 Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/truewayd/KDownloader/tree/main/sync-worker)

[Relay 源码（GPL-3.0）](sync-worker/) 包含 [Worker](sync-worker/worker.js)、[D1 建表脚本](sync-worker/schema.sql)和[本地密钥生成工具](sync-worker/provision.mjs)。[Cloudflare 部署向导](https://developers.cloudflare.com/workers/platform/deploy-buttons/)只会将这个子目录复制到你的 Git 账号。请先准备 Cloudflare 账号并连接 Git 服务。

1. **首次在本机生成凭据。** 在仓库根目录用 Node.js 24 执行以下命令。请使用仓库外仅自己可访问的新目录。已有同步库请沿用原凭据。

   ```sh
   mkdir ../kd-relay-private
   node sync-worker/provision.mjs ../kd-relay-private
   ```

2. **点击上方部署按钮。** 新建 Worker 和 D1 数据库，保留绑定名 `DB`。在 `DEVICE_KEYS` 机密字段中**只粘贴 `device-keys.txt` 的完整内容**，其中包含令牌摘要、同步库名称和密钥标识。请勿把设备令牌或恢复密钥填入 Cloudflare。构建命令留空，部署命令保留 `npm run deploy`，它会先初始化 D1 再发布 Worker。
3. **在本机生成设备导入码。** 将示例地址替换为部署后的 HTTPS 地址，不要附加路径。已有第 1 步生成的私密目录也可以直接使用，无需更换密钥或重新部署。

   ```sh
   node sync-worker/import-codes.mjs ../kd-relay-private https://relay.example.com
   ```

   两台设备分别使用 `device-1-kdr.txt` 和 `device-2-kdr.txt` 中的导入码。请勿将导入码填入部署向导。手动配置时，分别使用 `device-1.txt` 和 `device-2.txt` 中的令牌，共用 `recovery-key.txt` 中的恢复密钥。
4. **确认同步并备份。** 等待状态显示「已同步」。请单独备份恢复密钥，服务器无法找回。清空本机历史会断开 Relay，重新连接后可从云端补回缺失记录。

如果向导未提示输入机密，请在 Worker 设置中添加 `DEVICE_KEYS` 机密并重新部署。未携带令牌访问 `/v3/history` 返回 401 属正常现象。也可参考 [Wrangler 手动部署与设备撤销说明](sync-worker/SETUP.txt)。服务器可见请求时间、记录数量和大小。撤销令牌可以阻止后续访问，设备已有的本地副本仍会保留。

### 构建与加载

环境要求：

- 支持 Manifest V3 的 Google Chrome 或其他 Chromium 浏览器
- 用于测试的 Node.js
- 用于干净构建脚本的 PowerShell 7

```powershell
npm test
npm run test:python
npm run build
```

未打包扩展会生成到 `dist/KDownloader`。打开 `chrome://extensions`，启用**开发者模式**，选择**加载已解压的扩展程序**，然后选中该目录。

### 配置说明

- 可从扩展弹窗进入高级设置。
- 下载后端地址只能使用 `localhost` 或 `127.0.0.1`。
- API Key 默认可留空；仅在所选后端要求认证时配置。
- 恢复默认设置不会清除 IndexedDB 历史记录和 Pawchive 关注列表。
- `dist/` 是自动生成的构建产物，请勿手动编辑。

## TrueDown

<p align="center">
  <img src="truedown/web/truedown-logo.svg" width="96" alt="TrueDown Logo">
</p>

TrueDown 使用 Go 下载内核与 Tauri 原生桌面界面，支持 Windows、Linux 和 macOS。桌面、命令行与浏览器集成共用基于 aria2 的任务队列、配置和数据库。

### 主要功能

- 默认监听 `127.0.0.1:15151`，仅提供 CLI 和扩展使用的 API；图形界面由 Tauri 打包。
- 设置采用左侧分类、右侧设置项，默认进入「下载与速度」，日志和关于位于设置内；重新打开保留未保存的编辑。
- 默认提供图片、视频、音乐、压缩包、应用、文档、工程、其他分组，支持自定义分组、后缀和图标；任务状态通过下拉框筛选。
- 支持单个任务的信息与设置页；下载页默认只显示常用字段。代理默认使用系统设置，可选择自定义 HTTP(S) 代理或无代理。
- 日志自动刷新并跟随最新内容，按天或 4 MiB 轮转，最多保留 3 份归档、最长 7 天。
- Windows 正式桌面包支持空闲时自动更新及失败回滚，Aria2 Next 有独立的自动更新开关。
- 按操作系统提供登录时启动、托盘与窗口风格，Windows 支持 Mica 和按显示器 DPI 选择托盘图标，macOS 支持系统材质与 Retina 模板图标。
- 桌面任务界面支持新建、筛选、分页、表头正逆序排序、暂停、继续、重试、打开和移除任务，并提供整条队列的暂停与恢复。
- 每次提交 Dropbox 共享目录时可选择直接下载压缩包或有界并行展开，并可独立选择过滤；展开结果会批量导入任务队列。
- 将 Dropbox 与 Google Drive 作为可独立安装、移除的内置解析模块，并可在仪表盘中管理安装状态。
- 无需 Google Developer API Key 即可解析公开的 Google Drive 文件、大文件确认页、递归目录，以及 Docs/Sheets/Slides 导出。
- aria2 同时下载任务数会持久化，默认为 3，修改后立即生效。
- 对队列准入、请求大小、批量操作、文件名、目录、请求头和 aria2 参数设置明确上限。
- 支持可选的 API Key 认证；非回环监听必须同时启用认证和 TLS。
- 在同一监听端口实现 AB Download Manager 的 HTTP 浏览器集成兼容接口。
- 使用 SQLite 持久化任务状态，仪表盘快照不会包含敏感请求头。
- 仅在 aria2 确认任务状态后清理活动任务的临时数据；移除已完成记录不会删除下载文件。

### 构建与运行

环境要求：

- Windows、Linux 或 macOS，以及对应的 [Tauri 构建依赖](https://v2.tauri.app/start/prerequisites/)
- Go 1.26.9 或兼容且包含相应安全修复的新版本工具链
- Node.js 22 或更新版本、Rust 1.98.1
- Windows 使用仓库内的稳定 aria2；Linux/macOS 需安装 aria2

```powershell
Set-Location truedown
go test ./...
go vet ./...
npm ci --prefix desktop
pwsh -NoProfile -ExecutionPolicy Bypass -File build.ps1
```

Windows 包会生成到 `truedown/dist/TrueDown`，启动 `TrueDown.exe` 即可打开原生下载器。Linux/macOS 使用 `bash truedown/build-unix.sh <linux|darwin> <amd64|arm64>`，须在对应系统和架构上构建；详见 [桌面开发与打包](truedown/desktop/README.md)。

设置保留原有分类顺序，移除总览，每页独立保存。在「设置 → 启动与运行」可开启登录时自动启动，登录后驻留托盘。

原生界面与独立服务使用清晰的启动入口：

```text
TrueDown.exe                            打开桌面，复用同一配置的已有服务
TrueDown.exe --background               驻留托盘，暂不显示主窗口
truedown-core.exe serve                 前台运行独立服务
truedown-core.exe --data-dir "D:\Data"   指定配置根目录
```

桌面包包含独立内核和 HTTP 任务管理 CLI。只需 Go 的 Windows 内核开发包可运行 `pwsh -File truedown/build-core.ps1`，输出到 `truedown/dist/core/`：

```text
truedown-core.exe --data-dir "D:\TrueDownData"
truedown-cli.exe --data-dir "D:\TrueDownData" status
truedown-cli.exe add https://example.com/file.zip
truedown-cli.exe --json list --status downloading
truedown-cli.exe pause 12 13
truedown-cli.exe resume 12
truedown-cli.exe retry 13
truedown-cli.exe paths
truedown-cli.exe exit
```

内核默认前台运行，`http://127.0.0.1:15151` 仅提供 API，直接访问根地址返回纯文本 `405 Method Not Allowed`，其他网页和静态资源请求返回 404；图形操作请使用 TrueDown 桌面应用。CLI 与桌面共用服务端默认值、任务库及鉴权，CLI 不启动第二个下载管理器。全局参数放在命令前，命令参数放在 URL 或任务 ID 前；API Key 通过 `TRUEDOWN_API_TOKEN` 或配置目录中的 token 文件读取。启用认证后，HTTP 请求使用 `X-Api-Key`，不再签发或接受网页会话 Cookie。独立内核的程序升级由部署者管理。

启用认证且使用非默认数据目录时，各条 CLI 命令均需传入 `--data-dir`，或在当前终端设置 `TRUEDOWN_DATA_DIR`。`--data-dir` 选择本地凭据，连接地址仍由 `--endpoint` 或 `TRUEDOWN_ADDR` 指定。

新 Windows 配置使用 `%LOCALAPPDATA%\TrueDown`，按 `config/data/state/logs/cache` 分类。macOS 持久数据使用 `~/Library/Application Support/TrueDown`，日志和缓存分别放入 `~/Library/Logs/TrueDown`、`~/Library/Caches/TrueDown`。Linux 遵循 XDG 配置、数据、状态和缓存目录。配置根清单统一管理各类路径，界面不提供零散的文件路径设置。

`--data-dir` 优先于 `TRUEDOWN_DATA_DIR`，便携配置与识别到的程序旁旧数据仍使用原根目录。首次启动在独占锁下迁移已知数据并保留旧布局备份，下载文件与任务输出路径不变。设置和 `truedown-cli paths` 显示实际位置；任务默认值统一由服务端持久化。

Windows 用户可从 [TrueDown 发布页](https://github.com/truewayd/KDownloader/releases) 下载 `TrueDown-build-N-windows-amd64-setup.exe`，安装到当前用户目录。旧单文件版首次迁移也使用完整安装包。支持 ZIP 更新的旧原生版可通过随版本发布的兼容包迁移，之后使用安装包和第 3 版更新清单。

Windows 桌面版会分别检查程序和 NEXT 内核更新。可在侧栏暂停或继续下载，在设置中查看进度、重试或重启并安装更新。重新检查同一版本时会复用校验通过的文件，缺失或损坏的文件会触发重新下载。新版启动失败时会恢复上一版本，设置页显示回滚原因。详见[更新下载说明](truedown/docs/update-downloads.md)。

Linux 和 macOS 使用完整平台包更新。macOS 默认使用临时签名，配置 CI 凭据后可使用 Developer ID 签名和公证。完整设计和验证范围见 [TrueDown 核心与原生桌面](docs/truedown-core-and-tauri.md)。

如需远程监听，请通过 `TRUEDOWN_ADDR` 指定明确的网卡地址，设置 `TRUEDOWN_ALLOW_REMOTE=1`，启用 API Key 认证，并提供 `TRUEDOWN_TLS_CERT` 与 `TRUEDOWN_TLS_KEY`。程序会拒绝通配地址监听。

## 仓库结构

```text
background/       KDownloader Service Worker 与 RPC 处理器
sync-worker/      Relay v3 API、参考服务端与部署模板
content/          站点集成、共享内容 UI 与路由监听
popup/            扩展日常操作弹窗
shared/           扩展页面 UI 基础组件、国际化与图标精灵
tests/            Node 与 Python 测试
tools/            扩展构建和发布说明脚本
truedown/         TrueDown Go 内核、CLI、Tauri 桌面与平台构建脚本
changelog/        按产品路径维护的发布说明
```

## 完整验证

```powershell
npm test
python -m unittest tests/migrate_history_json_test.py
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/build-extension.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/read-latest-changelog.ps1 -Product KDownloader -OutputFile release-notes.md

Set-Location truedown
go test ./...
go vet ./...
```

## 发布

KDownloader 与 TrueDown 使用按路径触发的 GitHub Actions 工作流和独立版本标签。同一个提交同时修改两个产品路径时，可以分别发布两个版本。

## 许可证

请参阅 [LICENSE](LICENSE)。
