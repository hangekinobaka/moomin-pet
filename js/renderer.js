import * as spine from '../node_modules/@esotericsoftware/spine-webgl/dist/esm/spine-webgl.mjs';

// 配置由主进程读取并校验，渲染进程只消费结果。
// Config is read and validated in the main process; renderer only consumes it.
const config = await window.petBridge.getConfig().catch(() => ({
  walkSpeed: 34,
  walkAnimationScale: 1,
  clickReactionWeights: { hop: 3, greet: 7 },
}));
const settings = await window.petBridge.getSettings().catch(() => ({ walkSpeedMultiplier: 1, eyeTracking: true }));

const canvas = document.getElementById('pet-canvas');
const errorBox = document.getElementById('error');
const assetPrefix = new URL('./assets/spine_moomin/', window.location.href).href;

let skeleton = null;
let state = null;
let spineCanvasInstance = null;
let tightBounds = null;
let pendingInitialFit = true;
let walking = false;
let greeting = false;
let hopRemaining = 0;
let blinkIn = 3;
let facingRight = false;
let autoWalkActive = false;
let autoWalkDirection = 1;
let firstAutoWalkDone = false;
let autoWalkRemaining = 0;
let walkStartRemaining = 0;
let startWalkDuration = 0.333;
let autoMovePending = 0;
let nextAutoWalk = 5;
let boundsCenterX = 0;
let eyeTargetBone = null;
let eyePoseX = 0;
let eyePoseY = 0;
let cursorX = 0;
let cursorY = 0;
let cursorValid = false;
let eyeTrackingEnabled = settings && settings.eyeTracking !== false;
const rawMultiplier = Number(settings && settings.walkSpeedMultiplier);
let walkSpeedMultiplier = Number.isFinite(rawMultiplier) && rawMultiplier > 0 ? rawMultiplier : 1;
const EYE_TRACK_SMOOTH = 12;
const GREET_MIX = 0.12;
const WALK_TRANSITION_MIX = 0.12;
const HOP_DURATION = 0.46;
const AUTO_WALK_IDLE_MIN = 4;
const AUTO_WALK_IDLE_MAX = 9;
const AUTO_WALK_DURATION_MIN = 1.2;
const AUTO_WALK_DURATION_MAX = 2.8;
const AUTO_MOVE_MIN_STEP = 0.5;
const TARGET_HEIGHT = 520;
const MAX_WIDTH = 340;

function showError(message) {
  errorBox.hidden = false;
  errorBox.textContent = String(message);
}

// 用可见附件的顶点算包围盒；skeleton.data.bounds 包含 IK 控制骨，范围比角色本身大很多。
// Use visible attachment vertices instead of skeleton.data.bounds, which includes IK helper bones.
function computeTightBounds(skel) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const world = new Float32Array(8192);

  for (const slot of skel.slots) {
    const attachment = slot.pose.getAttachment();
    if (!attachment || !attachment.worldVerticesLength) continue;
    const count = attachment.worldVerticesLength;
    if (count > world.length) continue;
    attachment.computeWorldVertices(skel, slot, 0, count, world, 0, 2);
    for (let i = 0; i < count; i += 2) {
      const x = world[i];
      const y = world[i + 1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  if (minX === Infinity) {
    return { x: skel.data.x, y: skel.data.y, width: skel.data.width, height: skel.data.height };
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function fitCamera(app) {
  app.renderer.resize(spine.ResizeMode.Expand);
  const bounds = tightBounds || skeleton.data;
  const camera = app.renderer.camera;
  const padding = 1.03;
  camera.zoom = Math.max(bounds.width / camera.viewportWidth, bounds.height / camera.viewportHeight) * padding;
  camera.position.set(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, 0);
  camera.update();
}

// 动画播放速度 = 面板倍数 × config 里的动画系数。
// 窗口位移只用面板倍数，config 系数只微调动画，两者可分别调整。
// Animation speed = panel multiplier × config scale; window movement uses only the panel multiplier.
function walkAnimationTimeScale() {
  const scale = Number(config.walkAnimationScale);
  return walkSpeedMultiplier * (Number.isFinite(scale) && scale > 0 ? scale : 1);
}

// 渲染层的起步等待是真实秒数，动画越快等待越短；Spine 的 delay 用的却是缩放后的 trackTime，
// 所以 delay 仍传原始 startWalkDuration，只有这里的真实倒计时要除以动画播放速度。
// The renderer's wait is real seconds (shorter when faster), while Spine's delay uses scaled trackTime,
// so delay keeps the raw duration and only this real-time countdown is divided by the animation speed.
function scaledStartWalkDuration() {
  return startWalkDuration / walkAnimationTimeScale();
}

// 给 track 0 当前及排队的走路动画设置播放速度；idle/blink/greet 不受影响。
// Scale playback of current and queued walk entries on track 0; idle/blink/greet stay untouched.
function applyWalkTimeScale() {
  if (!state) return;
  const speed = walkAnimationTimeScale();
  let entry = state.tracks[0];
  while (entry) {
    const name = entry.animation && entry.animation.name;
    if (name === 'start-walk' || name === 'walk') entry.timeScale = speed;
    entry = entry.next;
  }
}

// 起步：先播一次 start-walk，再接循环 walk。
// Start: play start-walk once, then queue looping walk.
function playWalkStart() {
  const speed = walkAnimationTimeScale();
  const start = state.setAnimation(0, 'start-walk', false);
  start.timeScale = speed;
  start.setMixDuration(WALK_TRANSITION_MIX);
  const walk = state.addAnimation(0, 'walk', true, startWalkDuration);
  walk.timeScale = speed;
  walk.setMixDuration(0, startWalkDuration);
}

// 收步：倒放 start-walk，再接 idle。
// Stop: play start-walk backwards, then queue idle.
function playWalkStop() {
  const speed = walkAnimationTimeScale();
  const stop = state.setAnimation(0, 'start-walk', false);
  stop.reverse = true;
  stop.timeScale = speed;
  stop.setMixDuration(WALK_TRANSITION_MIX);
  const idle = state.addAnimation(0, 'idle', true, startWalkDuration);
  idle.setMixDuration(WALK_TRANSITION_MIX, startWalkDuration);
}

// 眼睛追踪：把 eye-target 移到鼠标世界坐标，IK 子骨 target-eye-l/r 驱动瞳孔。
// 只在「朝向侧」追踪（朝左时鼠标在角色左侧，朝右时鼠标在角色右侧），
// 鼠标越过中线到背后侧则平滑回到 setup 默认眼神。
// Move eye-target to the cursor's world position; track only on the facing side,
// otherwise ease back to the setup gaze.
function updateEyeTracking(delta) {
  if (!eyeTargetBone || !skeleton || !spineCanvasInstance) return;
  if (greeting) {
    // 问候动画自己驱动 eye-target，同步状态避免结束后跳变。
    eyePoseX = eyeTargetBone.pose.x;
    eyePoseY = eyeTargetBone.pose.y;
    return;
  }

  const centerX = canvas.clientWidth / 2;
  const onFacingSide = eyeTrackingEnabled && cursorValid && (facingRight ? cursorX > centerX : cursorX < centerX);
  let goalX = eyeTargetBone.data.setupPose.x;
  let goalY = eyeTargetBone.data.setupPose.y;

  if (onFacingSide) {
    const camera = spineCanvasInstance.renderer.camera;
    const world = camera.screenToWorld(new spine.Vector3(cursorX, cursorY, 0), canvas.clientWidth, canvas.clientHeight);
    // eye-target 父骨是 root，root 世界变换仅由 skeleton.scaleX/x/y 决定；反解出局部坐标。
    goalX = (world.x - skeleton.x) / skeleton.scaleX;
    goalY = (world.y - skeleton.y) / skeleton.scaleY;
  }

  const alpha = 1 - Math.exp(-EYE_TRACK_SMOOTH * delta);
  eyePoseX += (goalX - eyePoseX) * alpha;
  eyePoseY += (goalY - eyePoseY) * alpha;
  eyeTargetBone.pose.setPosition(eyePoseX, eyePoseY);
}

function scheduleAutoWalk() {
  nextAutoWalk = AUTO_WALK_IDLE_MIN + Math.random() * (AUTO_WALK_IDLE_MAX - AUTO_WALK_IDLE_MIN);
}

function cancelAutoWalk() {
  autoWalkActive = false;
  autoWalkRemaining = 0;
  walkStartRemaining = 0;
  autoMovePending = 0;
}

function startAutoWalk() {
  if (!state || walking || greeting || hopRemaining > 0) return;
  if (!firstAutoWalkDone) {
    autoWalkDirection = -1;
    firstAutoWalkDone = true;
  } else {
    autoWalkDirection = Math.random() < 0.5 ? 1 : -1;
  }
  facingRight = autoWalkDirection > 0;
  autoWalkActive = true;
  autoMovePending = 0;
  autoWalkRemaining = AUTO_WALK_DURATION_MIN + Math.random() * (AUTO_WALK_DURATION_MAX - AUTO_WALK_DURATION_MIN);
  walkStartRemaining = scaledStartWalkDuration();
  playWalkStart();
}

function stopAutoWalk() {
  if (!autoWalkActive) return;
  if (autoMovePending) window.petBridge.move(autoMovePending);
  cancelAutoWalk();
  scheduleAutoWalk();
  playWalkStop();
}

function setWalking(enabled) {
  if (!state || walking === enabled) return;
  walking = enabled;
  if (enabled) {
    greeting = false;
    hopRemaining = 0;
    cancelAutoWalk();
  } else {
    scheduleAutoWalk();
  }
  if (enabled) playWalkStart();
  else playWalkStop();
}

// 单击问候序列：转身到正面 → hi → 倒放转身回到左侧 → idle。
// Click greeting: turn to front → hi → play the turn backwards → idle.
function greet() {
  if (!state || greeting) return;
  greeting = true;
  hopRemaining = 0;
  cancelAutoWalk();
  scheduleAutoWalk();

  // 眨眼在 track 1 叠加，和面部动画一起会扭曲五官；问候期间清空并暂停它。
  // Blink on track 1 would overlay eye transforms and warp the face, so clear and pause it.
  state.setEmptyAnimation(1, 0);
  blinkIn = 3;

  const turn = state.setAnimation(0, 'turn-left-to-front', false);
  turn.setMixDuration(GREET_MIX);

  const hi = state.addAnimation(0, 'hi', false, 0);
  hi.setMixDuration(GREET_MIX);

  // 4.3 Runtime 的 TrackEntry.reverse 可以原生倒放动画，不需要反向生成关键帧。
  // TrackEntry.reverse in Spine 4.3 plays the animation backwards without generating reversed keys.
  const turnBack = state.addAnimation(0, 'turn-left-to-front', false, 0);
  turnBack.reverse = true;
  turnBack.setMixDuration(GREET_MIX);
  // 队列中的短动画可能不触发 complete，这里用 end 清理问候状态。
  // Queued short entries may not fire complete; use end to reset the greeting state.
  turnBack.listener = {
    end: () => { greeting = false; },
  };

  const idle = state.addAnimation(0, 'idle', true, 0);
  idle.setMixDuration(GREET_MIX);
}

// 小跳是渲染层的临时位移，不是 Spine 动画。
// Hop is a temporary render-level offset, not a Spine animation.
function hop() {
  if (!state) return;
  hopRemaining = HOP_DURATION;
  cancelAutoWalk();
  scheduleAutoWalk();
  state.setAnimation(1, 'blink', false);
  blinkIn = 4;
}

// 按权重挑选点击反应；以后新增反应时，在 config.json 加权重并在这里加分支即可。
// Pick a click reaction by weight; add new keys in config.json and a branch here.
function pickClickReaction() {
  const weights = config.clickReactionWeights || {};
  const entries = ['hop', 'greet']
    .map((name) => [name, Number(weights[name]) || 0])
    .filter(([, weight]) => weight > 0);
  if (!entries.length) return 'greet';

  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = Math.random() * total;
  for (const [name, weight] of entries) {
    roll -= weight;
    if (roll <= 0) return name;
  }
  return entries[entries.length - 1][0];
}

function playClickReaction() {
  if (!state || greeting || hopRemaining > 0) return;
  if (pickClickReaction() === 'hop') hop();
  else greet();
}

const app = {
  loadAssets(spineCanvas) {
    spineCanvas.assetManager.loadTextureAtlas('moomin.atlas');
    spineCanvas.assetManager.loadJson('moomin.json');
  },

  initialize(spineCanvas) {
    spineCanvasInstance = spineCanvas;
    try {
      const atlas = spineCanvas.assetManager.require('moomin.atlas');
      const json = spineCanvas.assetManager.require('moomin.json');
      const loader = new spine.AtlasAttachmentLoader(atlas);
      const skeletonJson = new spine.SkeletonJson(loader);
      const skeletonData = skeletonJson.readSkeletonData(json);
      const startWalk = skeletonData.findAnimation('start-walk');
      startWalkDuration = startWalk ? startWalk.duration : 0.333;

      skeleton = new spine.Skeleton(skeletonData);
      const stateData = new spine.AnimationStateData(skeletonData);
      stateData.defaultMix = 0.22;
      state = new spine.AnimationState(stateData);
      state.setAnimation(0, 'idle', true);
      state.apply(skeleton);
      skeleton.updateWorldTransform(spine.Physics.none);
      tightBounds = computeTightBounds(skeleton);
      boundsCenterX = tightBounds.x + tightBounds.width / 2;
      eyeTargetBone = skeleton.findBone('eye-target');
      if (eyeTargetBone) {
        eyePoseX = eyeTargetBone.pose.x;
        eyePoseY = eyeTargetBone.pose.y;
      }
      scheduleAutoWalk();

      const scale = Math.min(TARGET_HEIGHT / tightBounds.height, MAX_WIDTH / tightBounds.width);
      const margin = 6;
      const baseWidth = tightBounds.width * scale + margin * 2;
      const baseHeight = tightBounds.height * scale + margin * 2;
      window.petBridge.resize(baseWidth, baseHeight);

      fitCamera(spineCanvas);
    } catch (error) {
      showError(error && error.stack ? error.stack : error);
      throw error;
    }
  },

  update(_spineCanvas, delta) {
    if (!skeleton || !state) return;

    if (!greeting) {
      blinkIn -= delta;
      if (blinkIn <= 0) {
        state.setAnimation(1, 'blink', false);
        blinkIn = 3 + Math.random() * 4;
      }
    }

    if (hopRemaining > 0) {
      hopRemaining = Math.max(0, hopRemaining - delta);
      const progress = 1 - hopRemaining / HOP_DURATION;
      skeleton.y = Math.sin(progress * Math.PI) * 26;
    } else {
      skeleton.y = 0;
    }

    // 平时随机短时间走动；拖拽、问候、小跳期间不打扰。
    // Idle wandering; never interrupt dragging, greeting, or hopping.
    if (!walking && !greeting && hopRemaining <= 0) {
      if (autoWalkActive) {
        // 等 start-walk 播完再真正移动窗口。
        // Wait for start-walk before moving the window.
        if (walkStartRemaining > 0) {
          walkStartRemaining = Math.max(0, walkStartRemaining - delta);
        } else {
          autoWalkRemaining -= delta;
          // 每帧按真实时间累计位移，达到 0.5px 才移动，兼顾平滑和避免无效刷新。
          // Accumulate per frame and move once we reach 0.5px, balancing smoothness and redundant updates.
          autoMovePending += autoWalkDirection * config.walkSpeed * walkSpeedMultiplier * delta;
          if (Math.abs(autoMovePending) >= AUTO_MOVE_MIN_STEP) {
            window.petBridge.move(autoMovePending);
            autoMovePending = 0;
          }
          if (autoWalkRemaining <= 0) stopAutoWalk();
        }
      } else {
        nextAutoWalk -= delta;
        if (nextAutoWalk <= 0) startAutoWalk();
      }
    }

    // Spine 更新顺序：推进状态 -> 推进骨骼时间 -> 应用姿势 -> 设置朝向 -> 计算世界变换。
    // Spine order: state -> skeleton time -> apply pose -> set facing -> world transforms.
    state.update(delta);
    skeleton.update(delta);
    state.apply(skeleton);
    // 向右走用整体镜像；补偿 x 位移，让镜像后仍居中。
    // Mirror for right-facing and compensate x so the character stays centered.
    skeleton.scaleX = facingRight ? -1 : 1;
    skeleton.scaleY = 1;
    skeleton.x = facingRight ? boundsCenterX * 2 : 0;
    // 在 state.apply 之后、世界变换之前覆盖 eye-target，避免被动画重置且让 IK 当帧生效。
    updateEyeTracking(delta);
    skeleton.updateWorldTransform(spine.Physics.update);
  },

  render(spineCanvas) {
    spineCanvas.clear(0, 0, 0, 0);
    if (!skeleton) return;
    spineCanvas.renderer.begin();
    spineCanvas.renderer.drawSkeleton(skeleton);
    spineCanvas.renderer.end();
  },

  error(_spineCanvas, errors) {
    showError(Object.entries(errors).map(([key, value]) => `${key}: ${value}`).join('\n'));
  },
};

new spine.SpineCanvas(canvas, {
  app,
  pathPrefix: assetPrefix,
  webglConfig: { alpha: true, antialias: true },
});

// 到达屏幕边缘时掉头，并保持新的朝向。
// Turn around at the screen edge and keep the new facing direction.
window.petBridge.onEdge((edge) => {
  if (!autoWalkActive) return;
  if (edge === 'left') {
    autoWalkDirection = 1;
    facingRight = true;
  } else if (edge === 'right') {
    autoWalkDirection = -1;
    facingRight = false;
  }
});

// 主进程定时采样全局鼠标，坐标为相对窗口左上角的 CSS 像素。
// Main process samples the global cursor; coordinates are CSS pixels relative to the window.
window.petBridge.onCursor((x, y) => {
  cursorX = x;
  cursorY = y;
  cursorValid = true;
});

window.petBridge.onEyeTrackingChanged((enabled) => {
  eyeTrackingEnabled = Boolean(enabled);
});

window.addEventListener('resize', () => {
  if (!spineCanvasInstance || !tightBounds) return;
  spineCanvasInstance.renderer.resize(spine.ResizeMode.Expand);
  // 只在初始窗口尺寸确定后适配一次相机；后续 resize 重算缩放会导致拖拽时角色被放大。
  // Fit camera only once after initial resize; later zoom changes caused drag-time scaling.
  if (pendingInitialFit) {
    fitCamera(spineCanvasInstance);
    pendingInitialFit = false;
  }
});

// 用户通过面板改大小时显式重算相机；普通 resize 仍不重算，避免拖拽时被放大。
// Refit camera on explicit user resize only; normal resize must stay untouched to avoid drag scaling.
window.petBridge.onSizeChanged(() => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (spineCanvasInstance) fitCamera(spineCanvasInstance);
  }));
});

// 调整行走速度倍数时，立即同步正在播放/排队中的走路动画。
// Apply the new multiplier to walk animations already playing or queued.
window.petBridge.onWalkSpeedChanged((multiplier) => {
  const raw = Number(multiplier);
  if (!Number.isFinite(raw) || raw <= 0) return;
  walkSpeedMultiplier = raw;
  applyWalkTimeScale();
});

let dragging = false;
let moved = false;
let dragDistance = 0;
let pendingDx = 0;
let pendingDy = 0;
let dragFrame = 0;

function flushDrag() {
  dragFrame = 0;
  if (!pendingDx && !pendingDy) return;
  window.petBridge.drag(pendingDx, pendingDy);
  pendingDx = 0;
  pendingDy = 0;
}

canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  dragging = true;
  moved = false;
  dragDistance = 0;
  canvas.setPointerCapture(event.pointerId);
});

canvas.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  const rawDx = event.movementX || 0;
  const rawDy = event.movementY || 0;
  // movementX/Y 是光标相对位移，不受窗口移动影响；1px 死区用于过滤高 DPI 的亚像素漂移。
  // movementX/Y is cursor-relative and unaffected by window movement; 1px dead zone filters DPI subpixel drift.
  const dx = Math.abs(rawDx) >= 1 ? rawDx : 0;
  const dy = Math.abs(rawDy) >= 1 ? rawDy : 0;
  if (!dx && !dy) return;
  dragDistance += Math.abs(dx) + Math.abs(dy);
  if (dragDistance <= 4) return;
  moved = true;
  setWalking(true);
  pendingDx += dx;
  pendingDy += dy;
  if (!dragFrame) dragFrame = requestAnimationFrame(flushDrag);
});

function endDrag() {
  if (!dragging) return;
  dragging = false;
  flushDrag();
  setWalking(false);
  if (!moved) playClickReaction();
}

canvas.addEventListener('pointerup', (event) => {
  endDrag();
  canvas.releasePointerCapture(event.pointerId);
});

canvas.addEventListener('pointercancel', endDrag);

canvas.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  window.petBridge.menu();
});
