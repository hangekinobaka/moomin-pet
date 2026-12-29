import * as spine from '../node_modules/@esotericsoftware/spine-webgl/dist/esm/spine-webgl.mjs';

// 配置由主进程读取并校验，渲染进程只消费结果。
// Config is read and validated in the main process; renderer only consumes it.
const config = await window.petBridge.getConfig().catch(() => ({
  walkSpeed: 34,
  walkAnimationScale: 1,
  clickReactionWeights: { hop: 3, greet: 7, 'touch-face': 5 },
  hangDrag: {
    longPressMs: 200,
    dragFactor: 1,
    lift: 16,
    gravity: 700,
    bounce: 0.25,
    liftSmooth: 12,
    releaseFade: 0.25,
    physicsStrength: 25,
    physicsDamping: 0.93,
    physicsInertia: 0.5,
    physicsGravity: 0,
    physicsMass: 1.2,
  },
}));
const settings = await window.petBridge.getSettings().catch(() => ({ walkSpeedMultiplier: 1, eyeTracking: true }));
// 调试模式由主进程校验，打包版恒为 false。
const debugMode = config.debug === true;

const canvas = document.getElementById('pet-canvas');
const errorBox = document.getElementById('error');
const assetPrefix = new URL('./assets/spine_moomin/', window.location.href).href;

let skeleton = null;
let state = null;
let spineCanvasInstance = null;
let tightBounds = null;
let pendingInitialFit = true;
let walking = false;
// 面部反应进行中（问候序列 / 摸摸脸）；期间暂停眨眼、眼睛追踪、自动散步和新的点击反应。
// A face reaction is playing (greeting sequence / touch-face); it pauses blinking, eye tracking, auto walk and new click reactions.
let faceReaction = false;
// 面部反应代号；被打断的旧动画稍后还会发 end，用代号避免它误清掉新反应的状态。
// Face reaction token; an interrupted animation fires end later, so the token keeps it from clearing a newer reaction's state.
let faceReactionToken = 0;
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
let debugWalkActive = false;
let debugClickIndex = 0;
let squatBone = null;
let squatRestY = 0;
let squatTime = 0;
let squatArmed = false;
const debugKeys = { left: false, right: false };
let boundsCenterX = 0;
let eyeTargetBone = null;
let eyePoseX = 0;
let eyePoseY = 0;
let cursorX = 0;
let cursorY = 0;
let cursorValid = false;
let eyeTrackingEnabled = settings && settings.eyeTracking !== false;
let hangPivotBone = null;
let hangPivotSetupX = 0;
let hangPivotSetupY = 0;
let hangPivotDragX = 0;
let hangPivotDragY = 0;
let hangLiftY = 0;
let hangLiftVelY = 0;
let hangLiftFalling = false;
let hangReleaseFade = 0;
let pivotScreenX = 0;
let pivotScreenY = 0;
let dragMode = false;
let dragModePending = false;
let displayBounds = null;
let petBounds = null;
let petSize = null;
let contentOriginX = 0;
let contentOriginY = 0;
let pixelRatio = 1;
let lastShapeW = 0;
let lastShapeH = 0;
let dragWindow = null;
let dragAnchorScreenX = 0;
let dragAnchorScreenY = 0;
let dragPivotOffsetX = 0;
let dragPivotOffsetY = 0;
let dragAccumX = 0;
let dragAccumY = 0;
// 松手后物理还在收势时先不收回 shape，避免甩出去的身体被贴身区域裁掉。
// Delay shrinking the shape after release so a swinging body is not clipped by the tight region.
let dragReleasePending = null;
const physicsConstraints = [];
const constraintHangMix = new Map();
let baseCameraX = 0;
let baseCameraY = 0;
let baseZoom = 1;
const rawMultiplier = Number(settings && settings.walkSpeedMultiplier);
let walkSpeedMultiplier = Number.isFinite(rawMultiplier) && rawMultiplier > 0 ? rawMultiplier : 1;
const EYE_TRACK_SMOOTH = 12;
// 主进程已校验 config.json；这里再兜底一次，避免渲染层异常。
const hang = { ...config.hangDrag };
const FACE_MIX = 0.12;
const WALK_TRANSITION_MIX = 0.12;
const HOP_DURATION = 0.46;
// 落地缓冲下蹲：下压 hang_pivot2（父级 hang_pivot 未旋转，pose.y 减小即整体下移），
// 身体和腿根一起下沉，而脚部 IK 目标挂在 hang_pivot 上保持不动，膝盖自然弯曲。
// Landing squat: lower hang_pivot2 (pose.y down), so the whole body sinks while foot IK targets stay planted.
const SQUAT_DURATION = 0.36;
const SQUAT_COMPRESS = 0.28;
const SQUAT_DEPTH = 48;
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
const worldVerticesScratch = new Float32Array(8192);

function computeTightBounds(skel) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const slot of skel.slots) {
    const attachment = slot.pose.getAttachment();
    if (!attachment || !attachment.worldVerticesLength) continue;
    const count = attachment.worldVerticesLength;
    if (count > worldVerticesScratch.length) continue;
    attachment.computeWorldVertices(skel, slot, 0, count, worldVerticesScratch, 0, 2);
    for (let i = 0; i < count; i += 2) {
      const x = worldVerticesScratch[i];
      const y = worldVerticesScratch[i + 1];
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
  // 有效画布是 setShape 裁出的贴身区域 petBounds（CSS 像素），而非整屏 canvas。
  const viewW = petBounds ? petBounds.width : canvas.clientWidth;
  const viewH = petBounds ? petBounds.height : canvas.clientHeight;
  // baseZoom 统一用「世界单位 / CSS 像素」；Spine 的 camera.zoom 是「世界单位 / 设备像素」，需要除以 dpr。
  pixelRatio = canvas.clientWidth > 0 ? canvas.width / canvas.clientWidth : 1;
  baseZoom = Math.max(bounds.width / viewW, bounds.height / viewH) * padding;
  camera.zoom = baseZoom / pixelRatio;
  baseCameraX = bounds.x + bounds.width / 2;
  baseCameraY = bounds.y + bounds.height / 2;
  // 记录 hang_pivot 在贴身区域中的固定像素位置，后续相机始终锚定该点，保证抓取点就是旋转轴心。
  pivotScreenX = hangPivotBone
    ? viewW / 2 + (hangPivotSetupX - baseCameraX) / baseZoom
    : viewW / 2;
  pivotScreenY = hangPivotBone
    ? viewH / 2 - (hangPivotSetupY - baseCameraY) / baseZoom
    : viewH / 2;
  updateHangCamera();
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

// 拖拽悬挂：直接按鼠标位移在骨架坐标里拖动 hang_pivot，
// 让 hang_pivot2 的旋转物理和四肢 IK 的 x/y 物理都由真实位移驱动（和 Spine 编辑器一致）。
// 拖拽时窗口已铺满整屏，相机锚定挂点使其 1:1 跟随鼠标。
// Drag hang_pivot directly in skeleton space so both hang_pivot2 and limb IK physics react
// to real bone movement; the fullscreen window and anchored camera keep the pivot under the cursor.
function applyHangDrag(dx, dy) {
  if (!hangPivotBone || !skeleton || !spineCanvasInstance) return;
  dragAccumX += dx;
  dragAccumY += dy;
  const zoom = baseZoom || 1;
  const worldDx = dx * zoom * skeleton.scaleX * hang.dragFactor;
  const worldDy = -dy * zoom * hang.dragFactor;
  hangPivotDragX += worldDx;
  hangPivotDragY += worldDy;
  // 往下拖时撤掉托举，交给重力自然下落；往上拖则重新拎起。
  if (dy > 0) hangLiftFalling = true;
  else if (dy < 0) hangLiftFalling = false;
}

// 每帧推进抬起/下坠并写入 hang_pivot 位移与可调物理参数；
// 必须在 state.apply 之后、updateWorldTransform 之前执行，避免被动画重置且让物理当帧生效。
// Advance lift/gravity drop and write hang_pivot offset and configurable physics parameters after state.apply.
function updateHangPivot(delta) {
  const dt = Math.min(Math.max(delta, 0), 0.05);
  if (hangLiftFalling) {
    hangLiftVelY -= hang.gravity * dt;
    hangLiftY += hangLiftVelY * dt;
    if (hangLiftY <= 0) {
      hangLiftY = 0;
      // 每次松手后第一次触地触发下蹲，回弹不重复触发。
      if (squatArmed) {
        squatArmed = false;
        squatTime = SQUAT_DURATION;
      }
      // 触底轻微回弹，速度太小时直接停住，避免无限抖动。
      hangLiftVelY = Math.abs(hangLiftVelY) > 40 ? -hangLiftVelY * hang.bounce : 0;
    }
  } else if (walking) {
    const alpha = 1 - Math.exp(-hang.liftSmooth * dt);
    hangLiftY += (hang.lift - hangLiftY) * alpha;
    hangLiftVelY = 0;
  }

  if (hangPivotBone) {
    // hangLiftY 不做相机补偿，因此抬起和下坠是可见的；相机只补偿拖拽位移。
    hangPivotBone.pose.setPosition(
      hangPivotSetupX + hangPivotDragX,
      hangPivotSetupY + hangPivotDragY + hangLiftY
    );
  }

  // 下蹲曲线：快速下压后带回弹地恢复站立。
  let squatOffset = 0;
  if (squatTime > 0) {
    squatTime = Math.max(0, squatTime - dt);
    const progress = 1 - squatTime / SQUAT_DURATION;
    let factor = 0;
    if (progress < SQUAT_COMPRESS) {
      const u = progress / SQUAT_COMPRESS;
      factor = 1 - (1 - u) * (1 - u);
    } else {
      const u = (progress - SQUAT_COMPRESS) / (1 - SQUAT_COMPRESS);
      const c1 = 1.2;
      const c3 = c1 + 1;
      const ease = 1 + c3 * Math.pow(u - 1, 3) + c1 * Math.pow(u - 1, 2);
      factor = 1 - ease;
    }
    squatOffset = factor * SQUAT_DEPTH;
  }
  // 用基准值绝对赋值，避免未打关键帧的骨骼逐帧累加位移。
  if (squatBone) squatBone.pose.y = squatRestY - squatOffset;
  // hang-idle 没有物理 mix 时间线，切换时 Spine 会把 mix 归零；
  // 在 hang-idle 循环期间补上 hang-start 结束时达到的 mix，保持身体和四肢物理不断。
  const hangIdlePlaying = state && state.tracks[0] && state.tracks[0].animation
    && state.tracks[0].animation.name === 'hang-idle';
  // 松手后物理 mix 平滑衰减到 0，身体顺势收势而不是瞬间弹回站姿。
  let fade = 0;
  if (hangReleaseFade > 0) {
    hangReleaseFade = Math.max(0, hangReleaseFade - dt / Math.max(hang.releaseFade, 0.001));
    fade = hangReleaseFade;
  }
  for (const constraint of physicsConstraints) {
    // hang-start 只写物理约束的 mix，其余参数可由 config.json 的 hangDrag 覆盖。
    const pose = constraint.pose;
    pose.strength = hang.physicsStrength;
    pose.damping = hang.physicsDamping;
    pose.inertia = hang.physicsInertia;
    pose.gravity = hang.physicsGravity;
    pose.massInverse = 1 / hang.physicsMass;
    if (fade > 0) pose.mix = constraintHangMix.get(constraint) * fade;
    else if (hangIdlePlaying) pose.mix = constraintHangMix.get(constraint);
  }
}

// 松手或重新挂载时归零 hang_pivot 位移与相机补偿，并清空所有物理状态；
// hang_pivot 和相机同时复位，视觉位置不变，不会把复位误当成一次剧烈甩动。
// keepLift 用于松手：保留当前抬起高度，让姆明继续自然落地。
// keepPhysics 用于松手：保留物理状态，让 mix 平滑衰减（见 hangReleaseFade）。
// Reset hang_pivot and camera compensation together, clearing all physics state.
function resetHangState(keepLift = false, keepPhysics = false) {
  hangPivotDragX = 0;
  hangPivotDragY = 0;
  if (!keepLift) {
    hangLiftY = 0;
    hangLiftVelY = 0;
    hangLiftFalling = false;
  }
  if (!keepPhysics) {
    for (const constraint of physicsConstraints) {
      if (skeleton) constraint.reset(skeleton);
      constraint.pose.mix = constraint.data.setupPose.mix;
    }
    hangReleaseFade = 0;
  }
  // 相机由 updateHangCamera 按当前 petBounds / 拖拽锚点实时计算，避免复位造成跳位。
  if (spineCanvasInstance && !dragMode) updateHangCamera();
}

// 相机全程保持 baseZoom 不变，只调整位置：
// 平时把角色中心对齐 petBounds（setShape 的贴身区域）；拖拽时把 hang_pivot 锚定在鼠标抓取点的屏幕坐标上，
// shape 放开到整屏，身体绕挂点自由甩动不裁切，且全程没有窗口 resize，因此不会闪烁。
// Keep camera zoom constant; only move camera position to follow petBounds or pin hang_pivot under the cursor.
function updateHangCamera() {
  if (!spineCanvasInstance || !skeleton) return;
  const camera = spineCanvasInstance.renderer.camera;
  camera.zoom = baseZoom / pixelRatio;
  // 半宽/半高用 CSS 像素，和 baseZoom（世界单位 / CSS 像素）保持同一套单位。
  const halfW = canvas.clientWidth / 2;
  const halfH = canvas.clientHeight / 2;
  if (dragMode && dragWindow) {
    // 相机不跟随 hangLiftY，让抬起量在画面中可见。
    // 挂点是 root 的直接子骨，朝右时 root 会整体镜像（scaleX=-1, x=boundsCenterX*2），
    // 必须按镜像后的世界坐标锚定相机；否则相机补偿的是镜像前的位置，拖拽位移会带固定 offset 且被放大。
    // hang_pivot is a direct child of root, so root's mirror transform must be applied here;
    // anchoring the unmirrored position would offset and multiply the drag displacement when facing right.
    const pX = skeleton.x + skeleton.scaleX * (hangPivotSetupX + hangPivotDragX);
    const pY = skeleton.y + skeleton.scaleY * (hangPivotSetupY + hangPivotDragY);
    const sX = dragAnchorScreenX + dragAccumX - contentOriginX;
    const sY = dragAnchorScreenY + dragAccumY - contentOriginY;
    camera.position.set(
      pX - (sX - halfW) * baseZoom,
      pY + (sY - halfH) * baseZoom,
      0
    );
  } else if (petBounds) {
    const centerX = petBounds.x + petBounds.width / 2 - contentOriginX;
    const centerY = petBounds.y + petBounds.height / 2 - contentOriginY;
    camera.position.set(
      baseCameraX - (centerX - halfW) * baseZoom,
      baseCameraY + (centerY - halfH) * baseZoom,
      0
    );
  } else {
    camera.position.set(baseCameraX, baseCameraY, 0);
  }
  camera.update();
}

// 拖拽时先完整播一次 hang-start，再循环 hang-idle；
// addAnimation 必须显式传 hang-start 原始时长并用 setMixDuration(0, delay) 固定 delay，
// 否则默认 mix 会吃掉 delay，导致 hang-start 只播一小段。
// Play hang-start once in full, then loop hang-idle on track 0.
function playHang() {
  if (!state) return;
  resetHangState();
  const start = state.setAnimation(0, 'hang-start', false);
  start.setMixDuration(WALK_TRANSITION_MIX);
  const hangStartDuration = start.animation.duration;
  const idle = state.addAnimation(0, 'hang-idle', true, hangStartDuration);
  idle.setMixDuration(0, hangStartDuration);
}

// 眼睛追踪：把 eye-target 移到鼠标世界坐标，IK 子骨 target-eye-l/r 驱动瞳孔。
// 只在「朝向侧」追踪（朝左时鼠标在角色左侧，朝右时鼠标在角色右侧），
// 鼠标越过中线到背后侧则平滑回到 setup 默认眼神。
// Move eye-target to the cursor's world position; track only on the facing side,
// otherwise ease back to the setup gaze.
function updateEyeTracking(delta) {
  if (!eyeTargetBone || !skeleton || !spineCanvasInstance) return;
  if (faceReaction) {
    // 面部动画期间由动画接管眼睛，同步状态避免结束后跳变。
    // The face animation drives the eyes; sync the state to avoid a jump afterwards.
    eyePoseX = eyeTargetBone.pose.x;
    eyePoseY = eyeTargetBone.pose.y;
    return;
  }

  // 以姆明贴身区域的中心（而非整屏画布中心）判断鼠标是否在朝向侧。
  const centerX = petBounds
    ? petBounds.x + petBounds.width / 2 - contentOriginX
    : canvas.clientWidth / 2;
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
  if (debugMode) {
    nextAutoWalk = Infinity;
    return;
  }
  nextAutoWalk = AUTO_WALK_IDLE_MIN + Math.random() * (AUTO_WALK_IDLE_MAX - AUTO_WALK_IDLE_MIN);
}

function cancelAutoWalk() {
  autoWalkActive = false;
  autoWalkRemaining = 0;
  walkStartRemaining = 0;
  autoMovePending = 0;
}

function startAutoWalk() {
  if (debugMode) return;
  if (!state || walking || faceReaction || hopRemaining > 0) return;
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
    faceReaction = false;
    faceReactionToken++;
    hopRemaining = 0;
    squatTime = 0;
    squatArmed = false;
    cancelAutoWalk();
    playHang();
  } else {
    // 一放手立即回 idle；保留抬起高度，让姆明在 idle 中自然落地。
    // 物理 mix 不直接归零，而是平滑衰减，避免身体瞬间弹回站姿造成闪动。
    const fadeEnabled = hang.releaseFade > 0;
    resetHangState(true, fadeEnabled);
    hangReleaseFade = fadeEnabled ? 1 : 0;
    hangLiftFalling = true;
    squatArmed = true;
    const idle = state.setAnimation(0, 'idle', true);
    idle.setMixDuration(WALK_TRANSITION_MIX);
    scheduleAutoWalk();
  }
}

// 单击问候序列：转身到正面 → hi → 倒放转身回到左侧 → idle。
// Click greeting: turn to front → hi → play the turn backwards → idle.
function greet() {
  if (!state || faceReaction) return;
  faceReaction = true;
  const token = ++faceReactionToken;
  hopRemaining = 0;
  cancelAutoWalk();
  scheduleAutoWalk();

  // 眨眼在 track 1 叠加，和面部动画一起会扭曲五官；问候期间清空并暂停它。
  // Blink on track 1 would overlay eye transforms and warp the face, so clear and pause it.
  state.setEmptyAnimation(1, 0);
  blinkIn = 3;

  const turn = state.setAnimation(0, 'turn-left-to-front', false);
  turn.setMixDuration(FACE_MIX);

  const hi = state.addAnimation(0, 'hi', false, 0);
  hi.setMixDuration(FACE_MIX);

  // 4.3 Runtime 的 TrackEntry.reverse 可以原生倒放动画，不需要反向生成关键帧。
  // TrackEntry.reverse in Spine 4.3 plays the animation backwards without generating reversed keys.
  const turnBack = state.addAnimation(0, 'turn-left-to-front', false, 0);
  turnBack.reverse = true;
  turnBack.setMixDuration(FACE_MIX);
  // 队列中的短动画可能不触发 complete，这里用 end 清理面部反应状态。
  // Queued short entries may not fire complete; use end to reset the face reaction state.
  turnBack.listener = {
    end: () => { if (token === faceReactionToken) faceReaction = false; },
  };

  const idle = state.addAnimation(0, 'idle', true, 0);
  idle.setMixDuration(FACE_MIX);
}

// 摸摸脸：播放 touch-face，播完接 idle。
// Touch the face: play touch-face, then queue idle.
function touchFace() {
  if (!state || faceReaction) return;
  faceReaction = true;
  const token = ++faceReactionToken;
  hopRemaining = 0;
  cancelAutoWalk();
  scheduleAutoWalk();

  // touch-face 会缩放 eye-l/eye-r 骨骼并把瞳孔换成 eye-touched 附件；
  // 眨眼在 track 1 写的是同一批属性，叠加会让五官错乱，期间清空并暂停它。
  // touch-face scales the eye bones and swaps the pupil attachments; blink writes the same
  // properties on track 1, so clear and pause it to avoid a distorted face.
  state.setEmptyAnimation(1, 0);
  blinkIn = 3;

  const touch = state.setAnimation(0, 'touch-face', false);
  touch.setMixDuration(FACE_MIX);
  // touch-face 播完由 idle 接管，end 事件用于解除面部反应状态。
  // idle takes over when touch-face finishes; the end event clears the face reaction state.
  touch.listener = {
    end: () => { if (token === faceReactionToken) faceReaction = false; },
  };

  const idle = state.addAnimation(0, 'idle', true, 0);
  idle.setMixDuration(FACE_MIX);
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
  if (debugMode) {
    const sequence = ['hop', 'greet', 'touch-face'];
    const reaction = sequence[debugClickIndex % sequence.length];
    debugClickIndex = (debugClickIndex + 1) % sequence.length;
    return reaction;
  }
  const weights = config.clickReactionWeights || {};
  const entries = ['hop', 'greet', 'touch-face']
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
  if (!state || faceReaction || hopRemaining > 0) return;
  const reaction = pickClickReaction();
  if (reaction === 'hop') hop();
  else if (reaction === 'touch-face') touchFace();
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
      hangPivotBone = skeleton.findBone('hang_pivot');
      if (hangPivotBone) {
        hangPivotSetupX = hangPivotBone.data.setupPose.x;
        hangPivotSetupY = hangPivotBone.data.setupPose.y;
      }
      squatBone = skeleton.findBone('hang_pivot2');
      if (squatBone) squatRestY = squatBone.pose.y;
      const startPhysics = json.animations['hang-start'] && json.animations['hang-start'].physics;
      for (const constraint of skeleton.constraints) {
        if (!(constraint instanceof spine.PhysicsConstraint)) continue;
        physicsConstraints.push(constraint);
        const mixKeys = startPhysics && startPhysics[constraint.data.name] && startPhysics[constraint.data.name].mix;
        const lastKey = mixKeys && mixKeys[mixKeys.length - 1];
        // mix 关键帧缺省值是 1，和 Spine 的 PhysicsConstraintMixTimeline 一致。
        constraintHangMix.set(constraint, lastKey && Number.isFinite(lastKey.value) ? lastKey.value : 1);
      }
      scheduleAutoWalk();

      const scale = Math.min(TARGET_HEIGHT / tightBounds.height, MAX_WIDTH / tightBounds.width);
      const margin = 6;
      const baseWidth = tightBounds.width * scale + margin * 2;
      const baseHeight = tightBounds.height * scale + margin * 2;
      // 等主进程回传 pet:shape（含贴身区域尺寸）后再 fitCamera。
      window.petBridge.resize(baseWidth, baseHeight);
    } catch (error) {
      showError(error && error.stack ? error.stack : error);
      throw error;
    }
  },

  update(_spineCanvas, delta) {
    if (!skeleton || !state) return;

    if (!faceReaction) {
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

    // 平时随机短时间走动；拖拽、面部反应、小跳期间不打扰。
    // Idle wandering; never interrupt dragging, face reactions, or hopping.
    if (!walking && !faceReaction && hopRemaining <= 0) {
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
    // 在 state.apply 之后、世界变换之前覆盖 eye-target 与 hang_pivot，避免被动画重置且让物理/IK 当帧生效。
    updateEyeTracking(delta);
    updateHangPivot(delta);
    skeleton.updateWorldTransform(spine.Physics.update);
    updateHangCamera();
    // 抬起的身体还在甩 / 物理 mix 还在衰减时，保持全屏 shape 和拖拽相机；
    // 等收势完成再收回贴身 shape，且相机切换和收回落在同一帧。
    // Keep the fullscreen shape and drag camera while the body is still swinging,
    // then shrink and switch camera in the same frame.
    if (dragReleasePending) {
      dragReleasePending.remaining -= delta;
      const settled = hangReleaseFade <= 0 && hangLiftY <= 0 && Math.abs(hangLiftVelY) < 40 && squatTime <= 0;
      if (settled || dragReleasePending.remaining <= 0) {
        const { x, y } = dragReleasePending;
        dragReleasePending = null;
        applyDragReleaseTarget(x, y);
        restoreDragMode(x, y);
      }
    }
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

// 到达屏幕边缘时掉头，并保持新的朝向。调试模式下保持按键指定方向。
// Turn around at the screen edge and keep the new facing direction; debug mode obeys the held key.
window.petBridge.onEdge((edge) => {
  if (!autoWalkActive || debugMode) return;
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

// 主进程通过 setShape 更新贴身可见区域 / 拖拽整屏区域；窗口尺寸恒定，不触发 resize。
window.petBridge.onShape((shape) => {
  displayBounds = shape.display;
  petBounds = shape.bounds;
  // 画布左上角在屏幕 DIP 中的位置，用于把屏幕坐标换算成画布 CSS 坐标。
  contentOriginX = shape.content ? shape.content.x : (displayBounds ? displayBounds.x : 0);
  contentOriginY = shape.content ? shape.content.y : (displayBounds ? displayBounds.y : 0);
  if (shape.size) petSize = shape.size;
  if (!spineCanvasInstance || !tightBounds) return;
  // 初始化或用户主动缩放（贴身尺寸变化）时重算 baseZoom；拖拽展开整屏 shape 绝不重算 zoom。
  if (pendingInitialFit || (!shape.fullscreen
    && (shape.bounds.width !== lastShapeW || shape.bounds.height !== lastShapeH))) {
    lastShapeW = shape.bounds.width;
    lastShapeH = shape.bounds.height;
    fitCamera(spineCanvasInstance);
    pendingInitialFit = false;
  } else {
    updateHangCamera();
  }
});

window.addEventListener('resize', () => {
  if (!spineCanvasInstance || !tightBounds) return;
  spineCanvasInstance.renderer.resize(spine.ResizeMode.Expand);
  updateHangCamera();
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
let longPressTimer = 0;

function flushDrag() {
  dragFrame = 0;
  if (!pendingDx && !pendingDy) return;
  // 拖拽放开 shape 期间挂点由相机锚定跟随鼠标，无需再移动 petBounds。
  if (!dragMode && !dragModePending) window.petBridge.drag(pendingDx, pendingDy);
  pendingDx = 0;
  pendingDy = 0;
}

function clearLongPress() {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = 0;
  }
}

// 挂点在贴身区域内的像素偏移；朝右时骨架整体镜像，偏移量也要跟着左右翻。
// Pivot offset inside the tight shape; mirrored when facing right because the whole skeleton is flipped.
function pivotOffsetX() {
  const width = petBounds ? petBounds.width : canvas.clientWidth;
  const offset = pivotScreenX || width / 2;
  return facingRight ? width - offset : offset;
}

function pivotOffsetY() {
  return pivotScreenY || (petBounds ? petBounds.height / 2 : canvas.clientHeight / 2);
}

// 长按直接进入悬挂拖拽状态，不需要先移动；松手时不算单击。
// 只放开 setShape 并记录展开前挂点的屏幕坐标作为拖拽锚点。
// A long press activates hang dragging without movement and is not treated as a click.
async function startDrag() {
  if (moved || dragModePending) return;
  // 收势期间又按下拖拽：先把上一次松手收尾，让 petBounds 回到贴身区域再算锚点。
  // If a new drag starts while settling, finish the pending release first so the anchor is correct.
  if (dragReleasePending) {
    const { x, y } = dragReleasePending;
    dragReleasePending = null;
    applyDragReleaseTarget(x, y);
    restoreDragMode(x, y);
  }
  clearLongPress();
  moved = true;
  hangLiftFalling = false;
  dragAccumX = 0;
  dragAccumY = 0;
  dragModePending = true;
  // 先自己算出挂点的屏幕坐标并切到拖拽相机，再请求主进程放开 shape；
  // 这样 pet:shape 到达时相机已经就位，不会出现一帧被甩到屏幕中间的画面。
  dragPivotOffsetX = pivotOffsetX();
  dragPivotOffsetY = pivotOffsetY();
  dragAnchorScreenX = (petBounds ? petBounds.x : 0) + dragPivotOffsetX;
  dragAnchorScreenY = (petBounds ? petBounds.y : 0) + dragPivotOffsetY;
  dragMode = true;
  dragWindow = displayBounds || { x: 0, y: 0, width: 0, height: 0 };
  let bounds = null;
  try {
    bounds = await window.petBridge.beginDragMode();
  } catch (error) {
    console.warn('[hang] beginDragMode failed:', error);
  }
  dragModePending = false;
  if (bounds && bounds.now) {
    dragWindow = bounds.now;
    displayBounds = bounds.display || displayBounds;
  }
  if (!dragging) {
    // 展开 shape 期间已松手：立即收尾，避免卡在全屏 shape。
    const fadeEnabled = hang.releaseFade > 0;
    resetHangState(true, fadeEnabled);
    hangReleaseFade = fadeEnabled ? 1 : 0;
    applyDragReleaseTarget(dragAnchorScreenX + dragAccumX, dragAnchorScreenY + dragAccumY);
    restoreDragMode(dragAnchorScreenX + dragAccumX, dragAnchorScreenY + dragAccumY);
    return;
  }
  setWalking(true);
}

// 松手瞬间本地预测新的贴身区域并同步切回普通相机：
// 让「挂点归零」和「相机移动」落在同一帧渲染里，避免中间帧角色跳位造成闪一下。
function applyDragReleaseTarget(anchorX, anchorY) {
  const width = petSize ? petSize.width : (petBounds ? petBounds.width : 0);
  const height = petSize ? petSize.height : (petBounds ? petBounds.height : 0);
  if (!width || !height) return;
  dragMode = false;
  dragWindow = null;
  petBounds = {
    x: anchorX - dragPivotOffsetX,
    y: anchorY - dragPivotOffsetY,
    width,
    height,
  };
  updateHangCamera();
}

// 通知主进程把 shape 收到同样的位置；主进程回传的 pet:shape 与本地预测一致，不会再跳。
function restoreDragMode(anchorX, anchorY) {
  window.petBridge.endDragMode(anchorX, anchorY, dragPivotOffsetX, dragPivotOffsetY).catch((error) => {
    console.warn('[hang] endDragMode failed:', error);
  });
}

canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  dragging = true;
  moved = false;
  dragDistance = 0;
  clearLongPress();
  longPressTimer = setTimeout(() => {
    longPressTimer = 0;
    if (dragging) startDrag();
  }, hang.longPressMs);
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
  if (!moved) {
    dragDistance += Math.abs(dx) + Math.abs(dy);
    // 长按已激活则跳过 4px 起步阈值；快速拖动仍按原阈值立即进入拖拽。
    if (dragDistance <= 4) return;
    startDrag();
  }
  pendingDx += dx;
  pendingDy += dy;
  applyHangDrag(dx, dy);
  if (!dragFrame) dragFrame = requestAnimationFrame(flushDrag);
});

function endDrag() {
  if (!dragging) return;
  dragging = false;
  clearLongPress();
  flushDrag();
  if (!moved) {
    playClickReaction();
    return;
  }
  // 展开窗口的 IPC 尚未返回时，由 startDrag 在完成后负责收尾。
  if (dragModePending) return;
  const anchorX = dragAnchorScreenX + dragAccumX;
  const anchorY = dragAnchorScreenY + dragAccumY;
  // setWalking(false) 会立刻回 idle 并清空挂点位移，但抬起高度和物理 mix 仍在收势；
  // 先保持全屏 shape 让身体自由回摆，收势完成后再由 update() 收回贴身区域。
  // setWalking(false) clears the pivot offset, but lift and physics mix are still settling;
  // keep the fullscreen shape until update() finishes the release.
  setWalking(false);
  dragReleasePending = {
    x: anchorX,
    y: anchorY,
    // releaseFade 是物理收势时长；0.6s 下限 + 下蹲时长覆盖落地/回弹/缓冲，并作为兜底上限。
    // releaseFade is the physics settle time; the 0.6s floor plus squat covers landing, bounce and squash.
    remaining: Math.max(hang.releaseFade, 0.6) + SQUAT_DURATION,
  };
  // 收势期间 shape 仍全屏，但命中判断立刻回到贴身矩形，鼠标不会被整屏拦住。
  // The shape stays fullscreen while settling, but hit testing returns to the tight rect immediately.
  window.petBridge.notifyDragSettling(anchorX, anchorY, dragPivotOffsetX, dragPivotOffsetY);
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

// 调试模式：聚焦宠物窗口时按住 ← / → 持续朝对应方向行走，松开即停，不自动散步。
// Debug mode: hold Left/Right while the pet window is focused to walk that way; release to stop.
function updateDebugWalk() {
  if (!debugMode) return;
  if (debugKeys.left === debugKeys.right) {
    debugWalkActive = false;
    if (autoWalkActive) stopAutoWalk();
    return;
  }
  if (!state || walking) return;
  const direction = debugKeys.right ? 1 : -1;
  if (debugWalkActive && autoWalkActive) {
    autoWalkDirection = direction;
    facingRight = direction > 0;
    return;
  }
  faceReaction = false;
  faceReactionToken++;
  hopRemaining = 0;
  skeleton.y = 0;
  cancelAutoWalk();
  facingRight = direction > 0;
  autoWalkDirection = direction;
  autoWalkActive = true;
  debugWalkActive = true;
  autoMovePending = 0;
  autoWalkRemaining = Infinity;
  walkStartRemaining = scaledStartWalkDuration();
  playWalkStart();
}

window.addEventListener('keydown', (event) => {
  if (!debugMode) return;
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  if (event.repeat) return;
  if (event.key === 'ArrowLeft') debugKeys.left = true;
  else debugKeys.right = true;
  updateDebugWalk();
});

window.addEventListener('keyup', (event) => {
  if (!debugMode) return;
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  if (event.key === 'ArrowLeft') debugKeys.left = false;
  else debugKeys.right = false;
  updateDebugWalk();
});

window.addEventListener('blur', () => {
  if (!debugMode) return;
  debugKeys.left = false;
  debugKeys.right = false;
  updateDebugWalk();
});
