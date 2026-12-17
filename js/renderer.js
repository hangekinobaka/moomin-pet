import * as spine from '../node_modules/@esotericsoftware/spine-webgl/dist/esm/spine-webgl.mjs';

const canvas = document.getElementById('pet-canvas');
const errorBox = document.getElementById('error');
const assetPrefix = new URL('./assets/spine_moomin/', window.location.href).href;

let skeleton = null;
let state = null;
let spineCanvasInstance = null;
let tightBounds = null;
let pendingInitialFit = true;
let walking = false;
let hopRemaining = 0;
let blinkIn = 3;
const HOP_DURATION = 0.46;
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

function setWalking(enabled) {
  if (!state || walking === enabled) return;
  walking = enabled;
  state.setAnimation(0, enabled ? 'walk' : 'idle', true);
}

function hop() {
  hopRemaining = HOP_DURATION;
  if (state) state.setAnimation(1, 'blink', false);
  blinkIn = 4;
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

      skeleton = new spine.Skeleton(skeletonData);
      const stateData = new spine.AnimationStateData(skeletonData);
      stateData.defaultMix = 0.22;
      state = new spine.AnimationState(stateData);
      state.setAnimation(0, 'idle', true);
      state.apply(skeleton);
      skeleton.updateWorldTransform(spine.Physics.none);
      tightBounds = computeTightBounds(skeleton);

      const scale = Math.min(TARGET_HEIGHT / tightBounds.height, MAX_WIDTH / tightBounds.width);
      const margin = 6;
      const cssWidth = Math.round(tightBounds.width * scale + margin * 2);
      const cssHeight = Math.round(tightBounds.height * scale + margin * 2);
      window.petBridge.resize(cssWidth, cssHeight);

      fitCamera(spineCanvas);
    } catch (error) {
      showError(error && error.stack ? error.stack : error);
      throw error;
    }
  },

  update(_spineCanvas, delta) {
    if (!skeleton || !state) return;

    blinkIn -= delta;
    if (blinkIn <= 0) {
      state.setAnimation(1, 'blink', false);
      blinkIn = 3 + Math.random() * 4;
    }

    if (hopRemaining > 0) {
      hopRemaining = Math.max(0, hopRemaining - delta);
      const progress = 1 - hopRemaining / HOP_DURATION;
      skeleton.y = Math.sin(progress * Math.PI) * 26;
    } else {
      skeleton.y = 0;
    }

    // Spine 更新顺序：推进状态 -> 推进骨骼时间 -> 应用姿势 -> 锁定缩放 -> 计算世界变换。
    // Spine order: state -> skeleton time -> apply pose -> lock scale -> world transforms.
    state.update(delta);
    skeleton.update(delta);
    state.apply(skeleton);
    skeleton.scaleX = 1;
    skeleton.scaleY = 1;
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
  if (!moved) hop();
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
