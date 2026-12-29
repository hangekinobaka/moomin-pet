# Moomin 桌面宠物

![](assets/preview.gif)   

A Windows desktop pet built from the provided Spine 4.3 skeleton, rendered in a transparent, always-on-top Electron window.

Run `npm install` then `npm start`. The pet occasionally walks left or right, actually moving the window and turning around at screen edges while keeping its facing direction. Walking starts with `start-walk` and ends with it reversed. Drag to move, left-click to randomly hop or play a greeting sequence, right-click for the menu. The system-tray icon opens the same controls, including hide/show and quit. Open "设置…" from the right-click or tray menu to resize the pet with a live-preview slider; the value is saved in `settings.json`. `Ctrl+Alt+M` toggles click-through and `Ctrl+Alt+H` hides or shows the pet. Tune `walkSpeed` and `clickReactionWeights` in `config.json`; reload or restart to apply. The Spine-exported `moomin.atlas` is used as-is. See `SPINE_RUNTIME_LICENSE.txt` for Spine Runtime licensing.

用提供的 Spine 4.3 小人和动画制作的 Windows 桌面宠物。透明无边框窗口，默认在屏幕右下角。

## 启动

```bash
npm install
npm start
```
国内使用时，请先执行 `npm config set spine_mirror https://npmmirror.com/mirrors/spine/` 配置 Spine 镜像。
首次 `npm install` 需要下载 Electron 二进制文件。`package.json` 的 `config.electron_mirror` 已配置国内镜像（`npmmirror.com`），可避免从 GitHub 下载 151MB 文件时超时。

如果之前安装被中断，重新执行 `npm install` 即可补装；也可以直接运行：
```bash
node node_modules/electron/install.js
```

## 配置

`config.json` 是开发者参数入口（不是最终用户的设置界面）：

- `walkSpeed`：自动散步时窗口移动速度，单位像素/秒
- `walkAnimationScale`：走路动画（`start-walk` / `walk`）的播放速度系数，1 为正常，大于 1 加快、小于 1 减慢。**只影响动画**、不影响窗口位移；最终动画速度 = 此系数 × 设置面板里的行走速度倍数
- `clickReactionWeights`：点击反应权重，数值越大越常出现；比例会自动归一化
- `debug`：开发调试模式（`true` 开启，仅 `npm start` 有效，打包版强制关闭）。开启后不自动散步，点击姆明使其获得焦点后按 `←` / `→` 可控制左右行走（按住持续走、松开停止），单击反应按 `hop` → `greet` → `touch-face` 顺序循环播放

当前点击反应有 `hop`（小跳眨眼）、`greet`（问候序列）和 `touch-face`（摸摸脸），默认权重为 `hop: 3`、`greet: 7`、`touch-face: 5`。修改配置后用托盘菜单的“重新加载”，或重启应用即可生效。

## 设置面板

右键或托盘菜单的「设置…」打开设置面板，可调整大小与语言：

- **大小**：拖动滑块调整姆明大小（50%~150%），正中间是 100%（正常），窗口以中心为锚点缩放，不会跳回右下角。
- **行走速度**：调整走路速度倍数（0.25×~1.75×），正中间是 1×（正常），它是 `config.json` 里 `walkSpeed` 的倍数，窗口移动会跟着变快或变慢；动画播放速度也会变，但还额外受 `config.walkAnimationScale` 影响。idle、眨眼、问候不受影响。
- **语言**：在下拉框里选中文或 English，面板和右键/托盘菜单文字会立即切换，无需重启。
- 点「恢复默认」把大小和行走速度都回到 100% / 1×。

设置自动保存到 `settings.json`，下次启动仍然生效。语言只在首次启动时按系统语言选默认值（中文/繁体中文用中文，其他用英文）。如果面板有问题，删除 `settings.json` 即回到默认大小并重新检测语言。

## 打包

一条命令即可打包成免安装分发文件夹（不需要 electron-builder，直接复用本地已安装的 Electron 运行时）：

```bash
npm run build
```

打包后把整个 `dist/` 文件夹分发给用户即可，表层只有：

- `MoominPet.exe` —— 双击启动（带姆明图标）
- `Help.html` —— 中英文使用说明与常见问题解决办法（双击用浏览器打开）
- `LICENSE.txt` —— 中英对照展示用途许可协议
- `app/` —— Electron 运行时、程序文件和用户设置（`settings.json`）

运行效果与 `npm start` 一致。`dist/` 不提交到 git，也不含你的个人设置，首次运行会按系统语言自动初始化。以后改完代码重新执行 `npm run build` 会覆盖 `dist/`。

## GitHub 自动构建（CI）

构建流程定义在 `.github/workflows/build.yml`，在 GitHub 的 Windows runner 上执行 `npm ci` + `npm run build`，产出 `MoominPet-win-x64.zip`（即上述 `dist/` 全部内容打包）。**推 tag 只构建并上传 Artifact，不会自动发布 Release**，发版由你手动决定。

### 怎么触发构建

1. **推 tag 触发（推荐）**：不用手写版本号，`npm version` 会按 `package.json` 的 `version` 自动升版、生成版本提交并打 `v<版本>` tag，随后连同提交一起推送，即触发一次构建：

   ```bash
   npm version patch && git push --follow-tags
   ```

   - `patch` → `v1.0.1`、`minor` → `v1.1.0`、`major` → `v2.0.0`，也可直接指定 `npm version 1.1.0`
   - `npm version` 要求工作区干净，会更新 `package.json` 与 `package-lock.json` 并多出一次版本提交；`--follow-tags` 只推送与本次提交关联的 annotated tag
   - 若已手工打好 tag，也可 `git push --tags` 推送全部本地 tag，或 `git push origin v1.1.0` 只推单个

2. **手动触发**：打开 GitHub 网页 → 仓库 **Actions** → **Build MoominPet** → **Run workflow** → 选分支（一般选 `main`）→ 点运行按钮。可选参数：
   - `publish_release`：默认不勾选，只上传 Artifact；勾选才会创建/补传同名 Release 的 zip。
   - `release_tag`：发布用的标签名，留空时手动触发为 `manual-构建序号`，推 tag 时直接用该 tag 名。

> 注意：普通 `git push`（没有新 tag）不会触发 CI；上面的命令会把版本提交与 tag 一起推送，构建用的就是最新代码。

### 怎么下载 zip

- **Artifact**：进入 **Actions** → 对应的那次运行 → 页面底部 **Artifacts → `MoominPet-win-x64`**（需登录 GitHub，保留 90 天）。下载得到的是 GitHub 自动套的一层 zip，解压出 `MoominPet-win-x64.zip`，再解压即可得到 `MoominPet.exe` + `Help.html` + `LICENSE.txt` + `app/`。
- **Release（手动发版）**：从 Artifact 取出 `MoominPet-win-x64.zip`，到 **Releases → Draft a new release** 新建版本并上传该 zip；或在手动触发 CI 时勾选 `publish_release`，由 CI 直接创建/更新 Release 并附上 zip。

Electron 45 的 npm 包不再自带 `postinstall`，所以 CI 在 `npm ci` 后会显式执行 `node node_modules/electron/install.js` 下载运行时，并用 `ELECTRON_MIRROR` 走官方源（不受 `package.json` 里的国内镜像影响）。

## 操作

- 平时：每隔几秒会向左或向右走一小段（第一次固定朝左，之后随机），窗口会真的移动，碰到屏幕边缘会掉头，停下后保持当前朝向
- 眼睛追踪：鼠标位于姆明面朝的那一侧时，眼睛会跟着鼠标转动；鼠标移到另一侧（背后）时眼睛回正。面部动画（问候、摸摸脸）期间由动画控制眼睛。可在右键或托盘菜单勾选/取消「眼睛跟随鼠标」开关
- 按住 Left 拖动：移动 Moomin，拖动时播放 `walk`
- 单击：随机播放小跳眨眼、摸摸脸（`touch-face`），或问候序列（转身到正面 → `hi` → 倒放转身回到左侧 → `idle`）
- 右键：菜单（置顶 / 鼠标穿透 / 眼睛跟随鼠标 / 回到右下角 / 设置… / 重新加载 / 退出）
- 右下角状态栏托盘图标：左键或右键都能打开控制菜单（显示/隐藏、置顶、穿透、眼睛跟随鼠标、复位、设置…、重载、退出）
- `Ctrl+Alt+M`：切换鼠标穿透（穿透后鼠标点击会落到下面的窗口）
- `Ctrl+Alt+H`：隐藏 / 显示

## 动画

使用骨骼 JSON 里的 `idle`、`start-walk`、`walk`、`blink`、`turn-left-to-front`、`hi`、`touch-face`。开始走路时先播 `start-walk` 再进入 `walk`，停止时倒放 `start-walk` 再回 `idle`。平时会左右走动（第一次固定朝左，之后随机），窗口会真的移动并在屏幕边缘掉头；向右朝向用整体镜像实现，停下后保持朝向。单击会随机小跳眨眼，或播放 `touch-face`，或依次播放 `turn-left-to-front`、`hi`、倒放的 `turn-left-to-front`，最后回到 `idle`。倒放使用 Spine 4.3 的 `TrackEntry.reverse`，不需要额外生成反向动画。`hello` 动画在导出文件里是空的，所以没有直接使用。

## 资源说明

`assets/spine_moomin/moomin.atlas` 使用 Spine 官方导出的版本，直接替换导出文件即可，无需额外生成。`assets/tray.png` 是右下角托盘图标，可以从渲染截图裁出头部替换。

Spine 运行时许可证见 `SPINE_RUNTIME_LICENSE.txt`。使用 Spine Runtime 需遵守 Esoteric Software 的许可条款。

## 许可协议

本项目为展示用途，可下载查看并在本地运行观赏，但**不接受转发、再分发或修改后自用**。完整条款见 `LICENSE.txt`（中英对照）；第三方组件仍按其各自许可执行。

License: This is a display-only project. Downloading and local viewing are permitted, but redistribution and modification (including modified personal copies) are not. See `LICENSE.txt` for full terms; third-party components remain under their own licenses.

