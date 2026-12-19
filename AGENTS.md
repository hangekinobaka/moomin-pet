# AGENTS.md — Moomin 桌面宠物开发说明（AI Agent 必读）

> **所有 AI Agent 在开始任何修改前，必须先完整阅读本文档。**
> **All AI agents must read this file completely before making any changes.**

这是一个 Windows 桌面宠物项目：Spine 4.3 骨骼动画由 Electron 透明窗口承载。项目没有构建工具、没有打包脚本、没有测试框架；代码改动后主要靠 `npm start` 手动验证。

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
  preload.js          contextBridge 安全桥：drag / resize / menu 三个 IPC
index.html            页面入口，只有 canvas 和错误框
style.css             透明布局与 canvas 样式
assets/
  spine_moomin/
    moomin.json       Spine 骨架/动画数据
    moomin.atlas      Spine 官方 atlas
    moomin.png        Spine 官方 atlas 对应贴图
  tray.png            右下角托盘图标
config.json           用户可调参数（走路速度、点击动画权重等）
package.json          依赖、启动脚本、Electron 镜像配置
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
- 处理 `pet:get-config`、`pet:drag`、`pet:move`、`pet:resize`、`pet:menu` IPC，并通过 `pet:edge` 通知渲染层到边掉头
- `loadConfig()` 在 `js/main.js` 读取根目录 `config.json` 并校验/回退默认值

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

### preload `js/preload.js`

只暴露三个方法：

```js
window.petBridge.drag(width, height)
window.petBridge.resize(width, height)
window.petBridge.menu()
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

不要改回固定窗口尺寸；用户明确要求窗口只包住姆明。

---

## 6. 相机缩放规则（非常容易踩坑）

启动流程：

- 初始窗口尺寸变化时，第一次 resize 事件会调用 `fitCamera()` 并计算相机 zoom。
- 之后 resize 事件只调用 `renderer.resize()` 重建画布缓冲。
- `pendingInitialFit` 保证相机只在初始尺寸确定后适配一次。

原因：之前每次 resize 都重算 zoom，导致拖拽时 Windows 偶发 resize，角色跟着放大。

不要删除 `pendingInitialFit` 逻辑。不要在普通 resize 事件里重算 zoom。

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
    - 其余 70%：问候序列
      1. `turn-left-to-front`
      2. `hi`
      3. `turn-left-to-front` 倒放
      4. `idle`
  - 点击比例在 `config.json` 的 `clickReactionWeights` 里配置，使用权重而非概率，自动归一化。
  - 当前只有 `hop` 和 `greet` 两个点击反应；新增反应要同时加权重项和 `pickClickReaction()` 分支。
- 用户可调参数：
  - `walkSpeed`：自动散步速度（像素/秒），由 `config.walkSpeed` 读取，不再有硬编码常量。
  - `config.json` 在启动时读取；修改后需要用托盘“重新加载”或重启生效。
  - 配置错误/缺字段时由 `js/main.js` 的 `DEFAULT_CONFIG` 回退，不要让渲染进程崩溃。
- 平时自动散步：
  - **第一次自动散步固定朝左**（`firstAutoWalkDone` 保证），之后每次才随机方向；这是用户明确要求，不要改成随机
  - 空闲 4–9 秒后先播 `start-walk`，再随机播放 `walk` 1.2–2.8 秒，停止时倒放 `start-walk` 再回 `idle`
  - `start-walk` 播放期间窗口不动；进入 `walk` 后才开始移动
  - **窗口会真的移动**：渲染层每帧按真实 `delta` 累计位移，达到 `AUTO_MOVE_MIN_STEP = 0.5px` 就通过 `pet:move` 请求主进程 `setBounds`
  - 速度来自 `config.walkSpeed`（默认 34 px/s）；实测约 58 次/秒、每次约 0.75px，避免旧的 20Hz 大步卡顿
  - 主进程把窗口限制在 `workArea` 内，碰到左右边缘发 `pet:edge`，渲染层掉头并更新 `facingRight`
  - 停下后保持当前朝向，不强制回左
  - 拖拽、问候、小跳期间不启动自动散步；这些交互会取消当前自动散步并重新计时
  - 自动散步用 `pet:move` 而不是 `pet:drag`，这样鼠标穿透时仍能移动
  - 相关常量/配置：`AUTO_WALK_IDLE_MIN/MAX`、`AUTO_WALK_DURATION_MIN/MAX`、`config.walkSpeed`、`AUTO_MOVE_MIN_STEP`
- track 1：`blink`
  - 定时器每 3–7 秒播放
  - 问候序列开始时用 `setEmptyAnimation(1, 0)` 清空，并在 `greeting` 期间暂停计时；否则 blink 的眼睛缩放/位移会叠到 `turn`/`hi` 的五官上，导致脸歪。
- 倒放使用 Spine 4.3 的 `TrackEntry.reverse = true`，不要手写反向关键帧。
- 队列中的短动画可能不触发 `complete`，用 `end` 事件重置 `greeting` 标志。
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
skeleton.updateWorldTransform(spine.Physics.update);
```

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

- 右键菜单：`pet:menu` → `buildMenu().popup({ window })`
- 托盘：`Tray` + `assets/tray.png`
  - `click` 和 `right-click` 都弹 `buildTrayMenu()`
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
node --input-type=module --check < js/renderer.js
npm start
```

手动验证：

- 姆明正常显示，无白底
- 窗口贴合角色，四周只有很小边距
- 拖拽：窗口 1:1 跟手，不放大、不漂移、任务栏不闪
- 单击：小跳 + 眨眼
- 右键：菜单正常
- 托盘图标：左键/右键弹出菜单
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

## 14. 一句话摘要

**Electron 管窗口和系统交互，Spine WebGL 管动画渲染，preload 只暴露三个安全 IPC；窗口尺寸和拖拽逻辑非常敏感，修改前务必回归验证。**
