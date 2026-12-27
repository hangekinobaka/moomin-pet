# AGENTS.md — Moomin 桌面宠物

Windows 桌面宠物：Electron 45.7.0 透明窗口 + Spine 4.3.14 runtime（资源 4.3.23，`@esotericsoftware/spine-core`/`spine-webgl`）。无 bundler、测试或 lint；改动靠 `npm start` 手动验证。

## 命令
- `npm start` 开发；`npm run build` 打包成 `dist/MoominPet.exe` 免安装分发文件夹。
- 语法检查：`node --check js/main.js && node --check js/preload.js && node --check js/settings.js && node --input-type=module --check < js/renderer.js`
- `MOOMIN_DEBUG=1 npm start` 打开独立 DevTools，并把渲染层 console 转发到终端。
- Electron 国内镜像在 `package.json` 的 `config.electron_mirror`；不要新增 `.npmrc`（会产生 npm 未知配置警告）。

## 进程与资源
- `js/main.js`：`APP_ROOT = path.resolve(__dirname, '..')`（主进程位于 `js/`）。`js/renderer.js` 是 ES Module，直接导入 `../node_modules/@esotericsoftware/spine-webgl/dist/esm/spine-webgl.mjs`（bundle，已内联 spine-core）。
- 资源全部走 `pet://pet/...` 特权协议（`protocol.handle` + `MIME_TYPES`，`.atlas` 为 `text/plain`，`safeResolve` 限制在 `APP_ROOT`），不用 `file://`；两个 HTML 均有 CSP。
- `js/preload.js` 经 `contextBridge` 暴露 `window.petBridge`，主窗口与设置窗口共用；严格保持 `contextIsolation: true`、`nodeIntegration: false`。
- `assets/spine_moomin/moomin.{atlas,json,png}` 是官方导出（20 个 region，含 `nose`），不要手写或重新生成 atlas；`hello` 动画为空，勿依赖。

## 窗口与命中（核心约束）
- 窗口固定覆盖主显示器 `workArea` 整屏透明层（`transparent`、`frame:false`、`thickFrame:false`、`alwaysOnTop`、`skipTaskbar`、`will-resize` 中 `preventDefault()`）；**永不移动或 resize 窗口**，可见区域全靠 `win.setShape([local])` 裁出 `petBounds`。
- Chromium 在 `show()` / `did-finish-load` 会重置 shape → 必须在这两个事件调用 `reapplyShape()`；否则整屏 topmost 层拦截所有鼠标，并触发 Chrome 遮挡检测暂停网页绘制。
- 命中统一由 `startCursorTracking()`（33ms `screen.getCursorScreenPoint()`）→ `updateWindowHitTest()` 控制：仅光标在 `petBounds`（收势期间 `releaseRect`）或 `dragActive` 时交互，其余切 `setIgnoreMouseEvents(true, { forward: true })`；`setClickThrough()` 也走此函数，不要别处直接调用。Windows `WS_EX_TRANSPARENT` 同时让 Chrome 忽略本层遮挡。
- 窗口尺寸来自 `computeTightBounds(skeleton)`（遍历可见附件顶点；`skeleton.data.bounds` 含 IK 控制骨会大很多），按 `TARGET_HEIGHT=520`、`MAX_WIDTH=340`、边距 6 计算；`pet:resize` 上报**未缩放基准尺寸**，主进程存 `baseSize` 并乘 `sizeScale`。启动/复位用 `resetPosition()` 回右下角；`applySizeScale()` 保持窗口中心且不 `resetPosition()`，并发 `pet:size-changed`。

## 相机与朝向
- `baseZoom`（世界单位/CSS px）按 `petBounds` 而非整屏 canvas 计算，`camera.zoom = baseZoom / pixelRatio`。只在首次 `pet:shape`（`pendingInitialFit`）、非全屏 shape 尺寸变化、以及 `pet:size-changed` 的双重 rAF 后调用 `fitCamera()`；普通 `resize` 与拖拽展开全屏 shape 时绝不重算 zoom（否则角色被放大）。
- 朝右用整体镜像：`skeleton.scaleX = -1`、`skeleton.x = boundsCenterX * 2`；`pivotOffsetX()` 同步左右翻 `facingRight ? width - offset : offset`。
- `updateHangCamera()` 必须锚定**镜像后**的挂点世界坐标 `skeleton.x + skeleton.scaleX * (hangPivotSetupX + hangPivotDragX)`（挂点是 root 直接子骨）；用镜像前坐标会导致朝右拖拽位移被放大、松手回跳。

## 拖拽与松手
- 长按 `config.hangDrag.longPressMs`（200ms）或 `pointermove` 累计 >4px 进入悬挂拖拽；`movementX/Y` + 1px 死区 + rAF 合并（`flushDrag`）。不要改回 `setPosition`/`screenX,Y`（高 DPI 放大、漂移、任务栏闪烁）。
- 拖拽期间：主进程 `pet:begin-drag-mode` 把 shape 铺满整屏，渲染层在骨架空间移动 `hang_pivot`（`applyHangDrag`），相机把挂点钉在鼠标抓取点；窗口和 zoom 均不变。
- 松手：`setWalking(false)` 后由 `dragReleasePending` 保持全屏 shape 直到 `hangReleaseFade` / 落地收势完（`max(releaseFade, 0.6)` 兜底），期间 `pet:drag-settling` 把命中判断立刻切回 `releaseRect`；不要在 `endDrag()` 里直接收回 shape（会裁掉仍在甩动的身体）。

## Spine 更新顺序与动画
```js
state.update(delta); skeleton.update(delta); state.apply(skeleton);
skeleton.scaleX = facingRight ? -1 : 1; skeleton.scaleY = 1;
skeleton.x = facingRight ? boundsCenterX * 2 : 0;
updateEyeTracking(delta); updateHangPivot(delta);
skeleton.updateWorldTransform(spine.Physics.update);
updateHangCamera();
```
- `updateEyeTracking` / `updateHangPivot` 必须在 `state.apply` 之后、`updateWorldTransform` 之前，否则被动画覆盖或物理晚一帧；绘制前 `clear(0,0,0,0)` + `begin/drawSkeleton/end`。
- track 0：`idle` / `start-walk` / `walk` / `hang-start`→`hang-idle` / 问候序列；track 1：`blink`（3–7s）。倒放用 `TrackEntry.reverse`；排队动画的 delay 必须用 `setMixDuration(mix, delay)` 固定（默认 mix 会吃掉 delay）；`stateData.defaultMix=0.22`，面部 mix 0.12。
- 单击反应 `hop` / `greet` / `touch-face` 由 `config.clickReactionWeights` 归一化权重选择；新增反应要同时加权重和 `pickClickReaction()` 分支。`hop` 是渲染层临时位移 + blink；`greet` 为 `turn-left-to-front` → `hi` → 倒放 turn → `idle`。
- `greet` / `touch-face` 期间 `faceReaction=true`：`setEmptyAnimation(1,0)` 清 blink 并暂停眨眼计时、眼睛追踪、自动散步和新点击（blink 与 `touch-face` 写同一批眼部属性/附件，叠加必然错乱）。短排队动画可能不触发 `complete`，用 `end` + `faceReactionToken` 防止旧动画误清新反应状态。
- 自动散步：首次固定朝左（`firstAutoWalkDone`），空闲 4–9s → `start-walk` 播完才移动 → `walk` 1.2–2.8s → 倒放 `start-walk` → `idle`。窗口位移走 `pet:move`（穿透时仍可动），每帧累计 ≥0.5px 才发；位移速度 `config.walkSpeed × settings.walkSpeedMultiplier`，动画速度再乘 `config.walkAnimationScale`；`walkStartRemaining` 是除以动画速度后的真实秒数，但 `addAnimation` 的 delay 仍传原始 `startWalkDuration`（Spine delay 用缩放后的 trackTime）。碰 `workArea` 边缘发 `pet:edge` 掉头并保持朝向。
- 眼睛追踪：主进程按 `eyeTracking` 开关 33ms 采样光标 → `pet:cursor`；`eye-target` 子骨 IK 驱动瞳孔，只在朝向侧（以 `petBounds` 中心分界）跟随，局部坐标反解 `(world - skeleton.x/y) / skeleton.scaleX/Y`，指数平滑 `EYE_TRACK_SMOOTH=12`。Spine 4.3 setup 坐标在 `data.setupPose`，写入用 `pose.setPosition()`。关闭开关时主进程跳过采样省 IPC，眼睛平滑回正。

## 配置、设置、菜单
- `config.json` 为开发者参数（`walkSpeed`、`walkAnimationScale`、`clickReactionWeights`、`hangDrag`），主进程启动时校验并回退 `DEFAULT_CONFIG` / `HANG_DRAG_LIMITS`；改后需托盘「重新加载」或重启。生效值以 `config.json` 为准，不是 `DEFAULT_CONFIG`。
- `settings.json` 存用户设置（`sizeScale`、`language`、`walkSpeedMultiplier`、`eyeTracking`），删除即恢复默认并重测语言；打包版在 `dist/app/settings.json`（`isBundled` 判定），开发版在项目根。滑块范围同时写在 `js/main.js` 的 `SIZE_SCALE_*`/`WALK_SPEED_MULTIPLIER_*` 和 `settings.html` min/max，对称使 1.0 居中，改动需同步两处。
- 右键和托盘菜单每次弹出时现建；托盘图标 `assets/tray.png` 用 `nativeImage.createFromPath()` 加载（非 `pet://`）；`Ctrl+Alt+M` 穿透，`Ctrl+Alt+H` 隐藏/显示。
- 语言仅首次启动检测，必须用 `app.getPreferredSystemLanguages()`（`getLocale()` 在部分 Windows 返回空串）；取值 `zh-CN` / `en-US`，主进程用 `STRINGS`、设置面板用 `js/settings.js` 的 `data-i18n`。改设置一律 `{ ...settings, 字段 }`，避免抹掉其他字段。

## 打包（`build.js`）
- `npm run build` 会清空 `dist/`：复制 `node_modules/electron/dist` 到 `dist/app/`（删 `default_app.asar`），`APP_FILES` + **仅** `spine-webgl.mjs` 到 `dist/app/resources/app/`；按 `ELECTRON_PRUNE` 删 `dxcompiler.dll`、`d3dcompiler_47.dll`、`electron_wer.dll`、`chrome_200_percent.pak`；`locales/` 按 `KEEP_LOCALES` 只留 `en-US.pak`（Chromium 兜底）、`zh-CN.pak`；`electron.exe` 改名 `moomin-pet.exe`；系统 `csc.exe` 用 `assets/tray.png` 做的 ICO 编译表层 `MoominPet.exe` 启动器；写 `使用说明.txt`。不打包 `settings.json`。
- 保留 `vk_swiftshader.dll`/`vulkan-1.dll`（无 GPU 时 WebGL 后备）、`ffmpeg.dll`、`resources.pak`、`LICENSES.chromium.html`；不引入 electron-builder/packager。改 `APP_FILES` 要同步检查 renderer 的 spine 导入路径与 `APP_ROOT`。
- 打包后实跑 `dist/MoominPet.exe` 验证（启动器立即退出、子进程独立运行），记得清理残留 `moomin-pet.exe` 进程。

## 风格
中文回复与新增注释优先；不引入新依赖、打包器或框架；不擅自改动画资源或窗口/相机/拖拽逻辑；不留调试脚本、截图、测试文件在仓库。
