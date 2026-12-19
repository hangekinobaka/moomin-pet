# Moomin 桌面宠物

> **AI Agent 必读 / Required for AI agents:** 开始任何开发或修改前，请先完整阅读 `AGENTS.md`。/ Read `AGENTS.md` fully before making any changes.

A Windows desktop pet built from the provided Spine 4.3 skeleton, rendered in a transparent, always-on-top Electron window.

Run `npm install` then `npm start`. Drag to move, left-click to play a greeting sequence, right-click for the menu. The system-tray icon opens the same controls, including hide/show and quit. `Ctrl+Alt+M` toggles click-through and `Ctrl+Alt+H` hides or shows the pet. The Spine-exported `moomin.atlas` is used as-is. See `SPINE_RUNTIME_LICENSE.txt` for Spine Runtime licensing.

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

## 操作

- 按住 Left 拖动：移动 Moomin，拖动时播放 `walk`
- 单击：播放问候序列（转身到正面 → `hi` → 倒放转身回到左侧 → `idle`）
- 右键：菜单（置顶 / 鼠标穿透 / 回到右下角 / 重新加载 / 退出）
- 右下角状态栏托盘图标：左键或右键都能打开控制菜单（显示/隐藏、置顶、穿透、复位、重载、退出）
- `Ctrl+Alt+M`：切换鼠标穿透（穿透后鼠标点击会落到下面的窗口）
- `Ctrl+Alt+H`：隐藏 / 显示

## 动画

使用骨骼 JSON 里的 `idle`、`walk`、`blink`、`turn-left-to-front`、`hi`。单击会依次播放 `turn-left-to-front`、`hi`、倒放的 `turn-left-to-front`，最后回到 `idle`。倒放使用 Spine 4.3 的 `TrackEntry.reverse`，不需要额外生成反向动画。`hello` 动画在导出文件里是空的，所以没有直接使用。

## 资源说明

`assets/spine_moomin/moomin.atlas` 使用 Spine 官方导出的版本，直接替换导出文件即可，无需额外生成。`assets/tray.png` 是右下角托盘图标，可以从渲染截图裁出头部替换。

Spine 运行时许可证见 `SPINE_RUNTIME_LICENSE.txt`。使用 Spine Runtime 需遵守 Esoteric Software 的许可条款。

