# AGENTS.md — Moomin 桌面宠物开发说明（AI Agent 必读）

> **所有 AI Agent 在开始任何修改前，必须先完整阅读本文档。**
> **All AI agents must read this file completely before making any changes.**

这是一个 Windows 桌面宠物项目：Spine 4.3 骨骼动画由 Electron 透明窗口承载。项目没有 bundler、没有测试框架；代码改动后主要靠 `npm start` 手动验证。有一个零依赖打包脚本 `build.js`（`npm run build`），把本地 Electron 运行时直接组装成 `dist/moomin-pet.exe` 免安装程序。

---

## 1. 项目目标与 tech stack

- 目标：把用户提供的 Moomin Spine 资源显示成右下角的桌面宠物。
- 运行时：
  - Electron `45.7.0`
  - `@esotericsoftware/spine-core` / `spine-webgl` `4.3.14`
  - Spine 资源版本：`4.3.23`（同 minor，兼容）
- 没有 bundler。`js/renderer.js` 是 ES Module，直接从 `node_modules` 导入打包好的：
  - `../node_modules/@esotericsoftware/spine-webgl/dist/esm/spine-webgl.mjs`（相对 `js/renderer.js`）
- 所有资源通过自定义协议 `pet://pet/...` 提供，不用 `file://`。

启动：

```bash
npm install
npm start
```

国内镜像已经写在 `package.json` 的 `config.electron_mirror`。不要再新增 `.npmrc`，之前证明会产生 npm 未知配置警告。

---

## 2. 文件结构与职责

```text
js/                    所有项目 JS 都放在此目录
  main.js             Electron 主进程：窗口、协议、托盘、菜单、快捷键、IPC
  renderer.js         渲染进程：Spine 加载/更新/绘制、窗口自适应、拖拽交互
  preload.js          contextBridge 安全桥：配置 / 设置 / 拖拽 / 移动 / 缩放 / 菜单 IPC
  settings.js        设置面板页面逻辑（滑块实时预览）
index.html            页面入口，只有 canvas 和错误框
style.css             透明布局与 canvas 样式
settings.html         设置面板页面入口
settings.css          设置面板样式（普通不透明窗口）
assets/
  spine_moomin/
    moomin.json       Spine 骨架/动画数据
    moomin.atlas      Spine 官方 atlas
    moomin.png        Spine 官方 atlas 对应贴图
  tray.png            右下角托盘图标
config.json           开发者参数（走路速度、走路动画系数、点击动画权重等），不是最终用户的设置入口
settings.json         用户设置（sizeScale、language、walkSpeedMultiplier、eyeTracking），由设置面板/菜单写入；删除即回退默认
package.json          依赖、启动/打包脚本、Electron 镜像配置
build.js              零依赖打包脚本：组装本地 Electron 运行时到 dist/
dist/                 打包产物（gitignore），免安装 moomin-pet.exe
README.md             用户使用说明
SPINE_RUNTIME_LICENSE.txt  Spine Runtime 许可证
AGENTS.md             本文件，开发前必读
```

不要再创建 `generate-atlas.js` 或 `npm run atlas`。官方 atlas 已放入 `assets/spine_moomin/`，项目不负责生成 atlas。

`js/main.js` 中 `APP_ROOT = path.resolve(__dirname, '..')` 指向项目根目录；因为主进程文件已移入 `js/`，不要改回 `__dirname`。

---

## 3. 进程模型与安全边界

### 主进程 `js/main.js`

主进程拥有系统能力：

- 注册 `pet://` 协议并用本地文件响应请求（注意 MIME map）
- 创建 `BrowserWindow`
- 管理权限菜单、托盘菜单、全局快捷键
- 处理 `pet:get-config`、`pet:get-settings`、`pet:set-size`、`pet:reset-size`、`pet:set-language`、`pet:set-walk-speed`、`pet:reset-walk-speed`、`pet:drag`、`pet:move`、`pet:resize`、`pet:menu`、`pet:begin-drag-mode`、`pet:drag-settling`、`pet:end-drag-mode` IPC，并通过 `pet:edge`、`pet:size-changed`、`pet:walk-speed-changed`、`pet:cursor`、`pet:eye-tracking-changed`、`pet:shape` 通知渲染层
- `loadConfig()` 读取 `config.json`（开发者参数）；`loadSettings()` / `saveSettings()` 读写 `settings.json`（用户大小 + 语言 + 行走速度倍数 + 眼睛跟随开关）
- 创建独立的设置面板窗口（`settings.html`），同样保持 `contextIsolation: true` / `nodeIntegration: false`

窗口关键配置：

- `transparent: true`
- `frame: false`
- `alwaysOnTop: true`
- `resizable: false`
- `maximizable: false`
- `thickFrame: false`
- `will-resize` 中 `preventDefault()`
- `contextIsolation: true`
- `nodeIntegration: false`

这些配置是长期调试出来的，**不要随意删除**。

整屏透明层不能挡住用户干活：窗口固定覆盖主显示器工作区，只靠 `setPetShape()` → `win.setShape()` 裁出贴身区域。
`setShape` 建立的 window region 会被 Chromium 在 `show()` / 页面加载后重置（`reapplyShape()` 负责重设），
所以还要用 `updateWindowHitTest()` 在光标离开宠物区域时 `setIgnoreMouseEvents(true, { forward: true })`，
只有光标落在 `petBounds` 内或 `dragMode` 期间才恢复交互。Windows 的 `WS_EX_TRANSPARENT` 同时让 Chrome 的
窗口遮挡检测忽略本层，浏览器不会被判定为「被完全遮挡」而停止绘制。
`setClickThrough()` 与 `startCursorTracking()` 都走这个统一判断，**不要**再直接调用 `setIgnoreMouseEvents`。

### preload `js/preload.js`

按用途暴露以下安全方法（主宠物窗口和设置面板共用同一个 preload）：

```js
window.petBridge.getConfig()
window.petBridge.getSettings()
window.petBridge.setSizeScale(scale)
window.petBridge.resetSize()
window.petBridge.setLanguage(language)
window.petBridge.setWalkSpeedMultiplier(multiplier)
window.petBridge.resetWalkSpeed()
window.petBridge.onSizeChanged(callback)
window.petBridge.onWalkSpeedChanged(callback)
window.petBridge.drag(dx, dy)
window.petBridge.beginDragMode()
window.petBridge.notifyDragSettling(anchorX, anchorY, pivotOffsetX, pivotOffsetY)
window.petBridge.endDragMode(anchorX, anchorY, pivotOffsetX, pivotOffsetY)
window.petBridge.move(dx)
window.petBridge.resize(width, height)
window.petBridge.menu()
window.petBridge.onEdge(callback)
window.petBridge.onCursor(callback)
window.petBridge.onEyeTrackingChanged(callback)
```

严格保持 `contextIsolation: true` 和 `nodeIntegration: false`。不要把 Electron API 直接暴露给渲染进程。

### 渲染进程 `js/renderer.js`

渲染进程只做：

- 加载 Spine 资源
- 创建 `Skeleton` / `AnimationState`
- 每帧更新和绘制
- 处理 canvas 上的鼠标/指针事件
- 通过 `petBridge` 请求主进程移动/改大小/弹菜单

---

## 4. Spine 资源与路径约定

资源路径：

```js
const assetPrefix = new URL('./assets/spine_moomin/', window.location.href).href;
```

加载文件名固定为：

```js
assetManager.loadTextureAtlas('moomin.atlas');
assetManager.loadJson('moomin.json');
```

当前 atlas 是 Spine 官方导出文件，包含 20 个 region，与 JSON 附件匹配，包括 `nose`。不要手写或重新生成 atlas。

如果用户以后重新导出资源：

- 保持文件名为 `moomin.atlas`、`moomin.json`、`moomin.png` 可直接替换
- 文件名变了，只改 `js/renderer.js` 里 `loadTextureAtlas` / `loadJson` 和 atlas 引用的 PNG
- 更换素材后要核对 Spine minor 版本，避免 runtime 与 skeleton 不兼容

`hello` 动画在 JSON 里是空的，不要依赖它。

---

## 5. 窗口贴合角色的实现（重要）

窗口大小不是硬编码的，而是启动时按角色真实可见范围计算。

关键点：

1. `computeTightBounds(skeleton)` 遍历所有 slot 的当前附件，用 `computeWorldVertices()` 算世界坐标包围盒。
2. 不用 `skeleton.data.bounds`，因为它包含 IK 控制骨，范围比角色本身大很多。
3. 得到 tight bounds 后，按 `TARGET_HEIGHT = 520`、`MAX_WIDTH = 340`、边距 6px 计算窗口尺寸。
4. 通过 `petBridge.resize(w, h)` 请求主进程调整窗口。
5. 主进程 `pet:resize` 中调用 `setContentSize()`，然后用 `win.getBounds()` 回写 `windowWidth/windowHeight`，再 `resetPosition()`。
6. 渲染层 `pet:resize` 上报的是未缩放的基准尺寸，主进程保存为 `baseSize` 并乘 `sizeScale` 得到实际窗口尺寸（启动时仍走 `resetPosition()` 回到右下角）。用户改大小时主进程 `applySizeScale()` 用 `baseSize × sizeScale` 改窗口、保持窗口中心（不 `resetPosition()`），并发 `pet:size-changed` 让渲染层显式 `fitCamera()`。

不要改回固定窗口尺寸；用户明确要求窗口只包住姆明。

---

## 6. 相机缩放规则（非常容易踩坑）

启动流程：

- 初始窗口尺寸变化时，第一次 resize 事件会调用 `fitCamera()` 并计算相机 zoom。
- 之后 resize 事件只调用 `renderer.resize()` 重建画布缓冲。
- `pendingInitialFit` 保证相机只在初始尺寸确定后适配一次。

原因：之前每次 resize 都重算 zoom，导致拖拽时 Windows 偶发 resize，角色跟着放大。

不要删除 `pendingInitialFit` 逻辑。不要在普通 resize 事件里重算 zoom。

用户通过设置面板改大小时，主进程发 `pet:size-changed`，渲染层用双重 `requestAnimationFrame` 后显式调用 `fitCamera()`。这是唯一允许的额外重算路径，不要把它加进普通 resize 事件。

Spine 渲染前每帧锁定：

```js
skeleton.scaleX = 1;
skeleton.scaleY = 1;
```

这也是防止动画/外部状态导致放大的保险。不要删除。

---

## 7. 拖拽与高 DPI 处理（非常容易踩坑）

拖拽链路：

1. `pointerdown`：`setPointerCapture()`
2. `pointermove`：读 `event.movementX/Y`
3. 单事件 1px 死区，过滤高 DPI 亚像素抖动
4. 累计位移超过 4px 才进入 `walk` 动画
5. `pendingDx/pendingDy` 经 `requestAnimationFrame` 批量 flush
6. 主进程收到 `pet:drag` 后用 `setBounds({x, y, width, height})`

原因记录：

- `screenX/screenY` 在窗口移动后会反馈，造成漂移。
- 对每个指针事件都调用 `setPosition` 会导致任务栏疯狂闪烁。
- 高 DPI 下 `setPosition` 会让窗口每次增大 1–2px。
- `movementX/Y` + 死区 + rAF 合并 + `setBounds` 是目前稳定方案。

不要把这些逻辑简化回 `setPosition` 或 `screenX/Y`。

当前悬挂拖拽（`setShape` 全屏展开 + `hang_pivot` 物理）额外注意朝向：

- 窗口固定整屏不动，主进程只用 `setShape` 裁出贴身区域；拖拽时 shape 铺满屏幕，由相机把 `hang_pivot` 锚定在鼠标抓取点，不再移动窗口。
- `updateHangCamera()` 必须用**镜像后的挂点世界坐标** `skeleton.x + skeleton.scaleX * (hangPivotSetupX + hangPivotDragX)`（挂点是 root 的直接子骨）。朝右时 `scaleX=-1`、`x=boundsCenterX*2`，锚定镜像前的坐标会让拖拽位移被放大并在松手时往回跳一大截。
- `pivotOffsetX()` 也要按朝向左右翻（`facingRight ? width - offset : offset`）；它同时用于拖拽锚点和松手后 shape 的定位，漏掉会有固定水平 offset。

---

## 8. 动画规则

- track 0：`idle` / `start-walk` / `walk` / 问候序列
  - 默认 `idle`
  - 开始走路：`start-walk` 播满 → 循环 `walk`
  - 停止走路：倒放 `start-walk` 播满 → `idle`
  - 起步/收步统一走 `playWalkStart()` / `playWalkStop()`，自动散步和拖拽共用
  - `addAnimation` 必须显式传 `startWalkDuration` 并用 `setMixDuration(mix, delay)` 固定 delay，否则默认 mix 会吃掉 delay，导致 `start-walk` 只播一小段
  - 单击（未拖拽）随机触发：
    - `hop`：小跳 + 眨眼（渲染层临时位移，不是 Spine 动画）
    - `touch-face`：摸摸脸（Spine 动画，播完接 `idle`）
    - `greet`：问候序列
      1. `turn-left-to-front`
      2. `hi`
      3. `turn-left-to-front` 倒放
      4. `idle`
  - 点击比例在 `config.json` 的 `clickReactionWeights` 里配置，使用权重而非概率，自动归一化。
  - 当前点击反应有 `hop`、`greet`、`touch-face` 三个；新增反应要同时加权重项和 `pickClickReaction()` 分支。
- 用户可调参数：
  - `walkSpeed`：自动散步速度（像素/秒），由 `config.walkSpeed` 读取，不再有硬编码常量。
  - `walkSpeedMultiplier`：设置面板里的行走速度倍数（0.25–1.75，默认 1），存 `settings.json`。它作用于**窗口位移**，也参与动画播放速度。
  - `walkAnimationScale`：`config.json` 里的走路动画系数（默认 1），由开发者调整，**只影响动画播放**、不影响窗口位移。动画最终速度 = `walkSpeedMultiplier × walkAnimationScale`，通过 `walkAnimationTimeScale()` 计算。
  - 面板两个滑块的范围都刻意做成对称（大小 0.5–1.5、速度 0.25–1.75），使默认值 1.0 落在几何正中并标为「正常」；`SIZE_SCALE_MAX` / `WALK_SPEED_MULTIPLIER_MAX` 与 HTML 的 `min/max` 必须一致，改范围时两边一起改。
  - `config.json` 在启动时读取；修改后需要用托盘“重新加载”或重启生效。
  - 配置错误/缺字段时由 `js/main.js` 的 `DEFAULT_CONFIG` 回退，不要让渲染进程崩溃。
- 平时自动散步：
  - **第一次自动散步固定朝左**（`firstAutoWalkDone` 保证），之后每次才随机方向；这是用户明确要求，不要改成随机
  - 空闲 4–9 秒后先播 `start-walk`，再随机播放 `walk` 1.2–2.8 秒，停止时倒放 `start-walk` 再回 `idle`
  - `start-walk` 播放期间窗口不动；进入 `walk` 后才开始移动
  - **窗口会真的移动**：渲染层每帧按真实 `delta` 累计位移，达到 `AUTO_MOVE_MIN_STEP = 0.5px` 就通过 `pet:move` 请求主进程 `setBounds`
  - 窗口位移速度来自 `config.walkSpeed × settings.walkSpeedMultiplier`（默认 34 px/s × 1）；实测约 58 次/秒、每次约 0.75px，避免旧的 20Hz 大步卡顿
  - 走路动画（`start-walk` / `walk`）的 `TrackEntry.timeScale` 用 `walkAnimationTimeScale()` = `walkSpeedMultiplier × config.walkAnimationScale`；起步等待 `walkStartRemaining`（真实秒数）用 `startWalkDuration / 动画速度`，但 `addAnimation` 的 delay 仍传原始 `startWalkDuration` —— Spine 的 delay 比较的是已按 timeScale 缩放的 `trackTime`，除以倍数会让 walk 提前接管
  - 面板调倍数时主进程发 `pet:walk-speed-changed`，渲染层用 `applyWalkTimeScale()` 遍历 track 0 当前及排队条目即时生效；`config.walkAnimationScale` 只在启动时读取（改后需 reload/重启）；idle/blink/greet 不缩放
  - 主进程把窗口限制在 `workArea` 内，碰到左右边缘发 `pet:edge`，渲染层掉头并更新 `facingRight`
  - 停下后保持当前朝向，不强制回左
  - 拖拽、面部反应（问候 / 摸摸脸）、小跳期间不启动自动散步；这些交互会取消当前自动散步并重新计时
  - 自动散步用 `pet:move` 而不是 `pet:drag`，这样鼠标穿透时仍能移动
  - 相关常量/配置：`AUTO_WALK_IDLE_MIN/MAX`、`AUTO_WALK_DURATION_MIN/MAX`、`config.walkSpeed`、`config.walkAnimationScale`、`settings.walkSpeedMultiplier`、`AUTO_MOVE_MIN_STEP`
- track 1：`blink`
  - 定时器每 3–7 秒播放
  - 问候序列和摸摸脸开始时用 `setEmptyAnimation(1, 0)` 清空，并在 `faceReaction` 期间暂停计时；否则 blink 的眼睛缩放/位移会叠到 `turn`/`hi`/`touch-face` 的五官上，导致脸歪。
    - `touch-face` 会缩放 `eye-l`/`eye-r` 骨骼并把 `pupil-l/r` 换成 `eye-touched-l/r` 附件，和 `blink` 写的是同一批属性，两者叠加必然错乱，所以必须清空 track 1。
- 倒放使用 Spine 4.3 的 `TrackEntry.reverse = true`，不要手写反向关键帧。
- 队列中的短动画可能不触发 `complete`，用 `end` 事件重置 `faceReaction` 标志。
  - `touch-face` 播完由 `idle` 接管时，事件顺序是 `idle:start` → `touch-face:end`，所以 `end` 挂在 `touch-face` 条目上最稳。
  - 被打断的动画稍后还会发 `end`，用 `faceReactionToken` 代号判断，避免旧动画的 `end` 误清掉新反应的状态（`setWalking(true)` 也要递增代号）。
- 面部反应（问候 / 摸摸脸）期间暂停眨眼计时、眼睛追踪、自动散步和新的点击反应，统一用 `faceReaction` 标志判断。
- 问候序列中每段 mix 用 `entry.setMixDuration(0.12)`，不要只改 `mixDuration` 字段，否则 delay 不会重算。
- `stateData.defaultMix = 0.22`

每帧更新顺序必须保持：

```js
state.update(delta);
skeleton.update(delta);
state.apply(skeleton);
skeleton.scaleX = facingRight ? -1 : 1;
skeleton.scaleY = 1;
skeleton.x = facingRight ? boundsCenterX * 2 : 0;
updateEyeTracking(delta);
skeleton.updateWorldTransform(spine.Physics.update);
```

`updateEyeTracking` 必须在 `state.apply` 之后、`updateWorldTransform` 之前：问候动画里有 `eye-target` 关键帧，所以 `faceReaction` 期间跳过追踪、把平滑状态同步为当前 pose；其他动画（idle/walk/`touch-face`）没有 `eye-target` 关键帧，不会重置 pose。

### 眼睛追踪鼠标（eye-target）

- 骨架里有控制骨 `eye-target`（root 子骨），其子骨 `target-eye-l` / `target-eye-r` 通过 IK 约束驱动 `pupil-l` / `pupil-r`；移动 `eye-target` 即可让瞳孔看向目标。
- 鼠标全局坐标由主进程 `startCursorTracking()` 每 33ms 用 `screen.getCursorScreenPoint()` 采样，换算成相对窗口左上角的 CSS 坐标，经 `pet:cursor` 发给渲染层（仅坐标变化时发；窗口自动散步导致鼠标相对坐标变化时也会更新）。
- 渲染层 `updateEyeTracking(delta)`：只在「朝向侧」追踪 —— 朝左（`facingRight=false`）时 `cursorX < canvas.clientWidth/2`，朝右时 `cursorX > canvas.clientWidth/2`；鼠标越过中线到背后侧则平滑回到 `eye-target` 的 setup 位置（`data.setupPose.x/y`）。
- 开关 `settings.eyeTracking`（默认 `true`）：右键/托盘菜单的「眼睛跟随鼠标」checkbox 通过 `setEyeTracking()` 切换，持久化并发 `pet:eye-tracking-changed` 给渲染层；关闭时主进程跳过光标采样省 IPC，渲染层 `eyeTrackingEnabled=false` 使 `onFacingSide` 恒为 false，眼睛平滑回正。
- 坐标换算：`camera.screenToWorld(new spine.Vector3(cursorX, cursorY, 0), canvas.clientWidth, canvas.clientHeight)` 得世界坐标；因 `eye-target` 父骨是 root，而 root 世界变换仅由 `skeleton.scaleX/x/y` 决定，反解局部坐标 `pose.x = (world.x - skeleton.x) / skeleton.scaleX`、`pose.y = (world.y - skeleton.y) / skeleton.scaleY`，这样镜像朝右时也能对准鼠标。
- 用指数平滑 `1 - Math.exp(-EYE_TRACK_SMOOTH * delta)` 插值，避免眼睛瞬移；`EYE_TRACK_SMOOTH = 12`。
- Spine 4.3 的 `BoneData` 没有直接的 `x/y`，setup 坐标在 `data.setupPose.x/y`；写入用 `eyeTargetBone.pose.setPosition()`。

绘制前透明清屏：

```js
spineCanvas.clear(0, 0, 0, 0);
spineCanvas.renderer.begin();
spineCanvas.renderer.drawSkeleton(skeleton);
spineCanvas.renderer.end();
```

---

## 9. 菜单、托盘与快捷键

右键菜单和托盘菜单都要在每次弹出时现建，确保 checkbox 状态是最新的。

语言设置（中英文切换）：

- 语言取值只有 `zh-CN` / `en-US`，存在 `settings.json` 的 `language` 字段。
- 只在首次启动（无 `settings.json` 或文件里无 `language`）时检测：`zh` 开头（含繁体）用 `zh-CN`，否则 `en-US`，检测结果补写回文件。
- 检测必须用 `app.getPreferredSystemLanguages()` 遍历列表；`app.getLocale()` 在部分 Windows 环境返回空串，曾导致中文系统被判成英文。
- 主进程用 `STRINGS` + `t(key)` 生成菜单项和面板窗口标题；`js/settings.js` 有独立的面板文案表，用 `data-i18n` 属性批量刷新文字。
- 切换语言后菜单下次弹出即为新文案（菜单现建）；面板文字由 `applyLanguage()` 即时刷新。
- 改 `set-size` / `reset-size` / `set-walk-speed` / `reset-walk-speed` 时务必用 `{ ...settings, 字段: ... }`，不要整体替换 `settings`，否则其他用户设置字段会被抹掉。

- 右键菜单：`pet:menu` → `buildMenu().popup({ window })`
- 托盘：`Tray` + `assets/tray.png`
  - `click` 和 `right-click` 都弹 `buildTrayMenu()`
- 两个菜单都有「设置…」入口，通过 `openSettings()` 打开独立设置面板窗口
- 全局快捷键：
  - `Ctrl+Alt+M`：鼠标穿透
  - `Ctrl+Alt+H`：隐藏/显示，和托盘共用 `setHidden()`

托盘图标路径是 `assets/tray.png`，用 `nativeImage.createFromPath()` 加载，不走 `pet://` 协议。

---

## 10. 已知历史问题 / 不要重复踩坑

1. **Electron 二进制下载失败**：默认从 GitHub 下载 151MB 容易超时。`package.json` 已配 `electron_mirror`。
2. **窗口比角色大**：`skeleton.data.bounds` 包含 IK 骨，必须用可见附件顶点算 tight bounds。
3. **拖拽放大**：曾有两类原因：
   - resize 时重算相机 zoom
   - 高 DPI 下 `setPosition` 每次增大窗口尺寸  
   当前方案见第 6、7 节。
4. **任务栏闪烁**：每个指针事件都 `setPosition` 导致，包括 0 位移事件。现在过滤 0 位移并 rAF 合并。
5. **拖拽下移错觉**：实际是窗口变大导致下边缘下移，不是位置改变。
6. **atlas 覆盖**：官方 atlas 已放入项目，不要恢复 atlas 生成脚本。
7. **朝右拖拽位移不对**：`hang_pivot` 是 root 的直接子骨，朝右时整个骨架镜像；拖拽相机和 `pivotOffsetX()` 曾按镜像前的坐标锚定，导致角色被甩到屏幕另一侧、松手又跳回来。修法见第 7 节，不要再改回 `hangPivotSetupX + hangPivotDragX`。
8. **开着桌宠打不开网页 / 网页内容不显示**：整屏置顶透明层的 window region 被 Chromium 重置后，会变成盖住整个屏幕的 topmost 窗口，既拦截鼠标又触发 Chrome 的遮挡检测（暂停网页绘制）。靠 `updateWindowHitTest()` 动态穿透 + `reapplyShape()` 解决，见第 3 节；不要以为透明就等于穿透。
9. **松手瞬间身体被剪裁**：`setWalking(false)` 会保留抬起高度并让物理 mix 平滑衰减，身体还在甩，但旧代码同帧就把 shape 收回贴身矩形。现在由 `dragReleasePending` 保持全屏 shape 直到 `hangReleaseFade`/落地都收势完（0.6s 兜底），期间靠 `pet:drag-settling` 把命中判断切回 `releaseRect`，既不裁身体也不整屏拦鼠标。不要在 `endDrag()` 里直接调用 `applyDragReleaseTarget()`。

---

## 11. 修改代码前的检查清单

每次修改前，agent 应确认：

- [ ] 已阅读本文档
- [ ] 改动是否影响 `pet://` 路径或 MIME？
- [ ] 改动是否影响窗口尺寸/位置/透明/置顶？
- [ ] 改动是否影响相机 zoom 或 skeleton scale？
- [ ] 改动是否影响拖拽死区、rAF 批量、`setBounds`？
- [ ] 改动是否影响 Spine 更新顺序？
- [ ] 新增资源是否放在正确路径，并通过 `pet://` 可访问？
- [ ] 是否保持 `contextIsolation` 和 `nodeIntegration: false`？

---

## 12. 修改后验证清单

最低验证：

```bash
node --check js/main.js
node --check js/preload.js
node --check js/settings.js
node --input-type=module --check < js/renderer.js
npm start
```

手动验证：

- 姆明正常显示，无白底
- 窗口贴合角色，四周只有很小边距
- 拖拽：窗口 1:1 跟手，不放大、不漂移、任务栏不闪
- 单击：小跳 + 眨眼 / 摸摸脸（`touch-face`）/ 问候序列
- 右键：菜单正常
- 托盘图标：左键/右键弹出菜单
- 右键或托盘「设置…」：面板打开，拖动滑块姆明实时变大/变小，窗口保持中心不跳到右下角；重开面板保留上次大小，「恢复默认」回到 100%
- 语言：首次启动按系统语言取默认，面板切换后菜单和面板文字同步变，改大小后语言不丢失，重启保持
- 行走速度：面板调倍数改变窗口位移；`config.walkAnimationScale` 单独改动画快慢（reload 生效），idle/blink/问候不受影响，重启保持
- 眼睛追踪：鼠标在姆明朝向侧时瞳孔跟随、越过中线到背后侧回正；朝右镜像时同样对准鼠标；问候时眼睛交给动画；菜单「眼睛跟随鼠标」可关闭，关闭后眼睛回正、重启保持
- 缩放后再拖拽：仍然 1:1 跟手、不放大
- `Ctrl+Alt+M` 鼠标穿透
- `Ctrl+Alt+H` 隐藏/显示
- 退出后托盘图标消失、进程结束

如果有条件，建议在高 DPI（125%/150%）和双屏环境复测拖拽。

---

## 13. 风格与边界

- 用户使用中文，回复和新增注释优先中文；已有中英双语注释可保持。
- 不要引入不必要的依赖、打包器、框架。
- 不要改 `package.json` 的 Electron / Spine 版本，除非明确要求并处理兼容性。
- 不要擅自改动画资源或窗口行为；这些是长期调出来的结果。
- 不要把调试代码、截图、PowerShell 测试脚本留在仓库。
- 新功能优先以最小改动接入现有三进程结构。

---

## 14. 打包（免安装分发文件夹）

用户要求分发文件夹「表层只有 exe 和一个中文说明，其余全放二级文件夹」，因此加了零依赖打包脚本 `build.js`，命令 `npm run build`：

- 目标结构：`dist/` 表层只有 `MoominPet.exe`（原生启动器，带姆明图标）+ `使用说明.txt` + `app/`；Electron 运行时、项目文件、settings 全在 `app/` 里。
- `MoominPet.exe` 由系统自带 .NET Framework 的 `csc.exe` 编译一个几十行 C# 启动器生成（`/target:winexe` 无控制台窗口，`/win32icon` 用 `assets/tray.png` 包成的 ICO），启动 `app/moomin-pet.exe` 后自己退出；用 `Application.ExecutablePath` 相对定位，整个 `dist` 可移动/复制。
- 组装方式：把 `node_modules/electron/dist` 复制到 `dist/app/`，删 `default_app.asar`，把项目文件放入 `dist/app/resources/app/`，把 `electron.exe` 改名为 `moomin-pet.exe`。
- 只打包生产依赖 `@esotericsoftware/spine-core` / `spine-webgl`（渲染进程从 `app/resources/app/node_modules` 导入），以及 `APP_FILES` 列出的项目文件和 `config.json`。
- **不打包 `settings.json`**（用户个人设置），让首次运行自动检测系统语言与默认值；`js/main.js` 用 `isBundled`（`path.resolve(app.getAppPath(),'..','..') === path.dirname(process.execPath)`）判断打包版，把 `settings.json` 放到二级 `app/` 根（与真正 exe 同级），开发版仍放项目根 `APP_ROOT`。
- **裁剪 `locales/`**：只保留 `en-US.pak`、`en-GB.pak`、`zh-CN.pak`、`zh-TW.pak`（`en-US` 是 Chromium 兜底语言必须留），其余删掉省约 47MB（369M → 322M）。
- 不引入 electron-builder / electron-packager：国内下载 winCodeSign、nsis 等资源容易失败，直接组装本地运行时 + csc 编译启动器最稳。
- 改动 `APP_FILES` 清单时要同步考虑 `js/renderer.js` 的 spine 导入路径和 `APP_ROOT` 相对路径；改完 `npm run build` 后应实跑 `dist/MoominPet.exe` 验证（注意启动器会立刻退出、子进程独立运行，验证后要清理残留的 `moomin-pet.exe` 进程）。

---

## 15. 一句话摘要

**Electron 管窗口和系统交互，Spine WebGL 管动画渲染，preload 只暴露安全 IPC；窗口尺寸和拖拽逻辑非常敏感，相机只在初始化和用户主动缩放时重算，修改前务必回归验证。**
