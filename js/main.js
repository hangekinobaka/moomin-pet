const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, screen, protocol, globalShortcut } = require('electron');
const fs = require('fs');
const path = require('path');

// 注册自定义安全协议，让渲染进程能通过 XHR 加载本地资源。
// Register a secure custom scheme so local assets can be loaded via XHR from the renderer.
protocol.registerSchemesAsPrivileged([
  { scheme: 'pet', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true } },
]);

// main.js 位于 js/ 目录，资源根目录是它的上一级。
// Project root is one level above js/ where main.js lives.
const APP_ROOT = path.resolve(__dirname, '..');
let windowWidth = 360;
let windowHeight = 620;
let win = null;
let tray = null;
let settingsWin = null;
let baseSize = null;
let clickThrough = false;
// 整屏透明层平时必须让鼠标穿透，否则会盖住浏览器等窗口；只有光标落在宠物区域时才接收交互。
// The fullscreen transparent layer must pass mouse events through unless the cursor is over the pet.
let windowInteractive = true;
// 穿透时是否向渲染层转发鼠标移动事件（设置窗口打开时关闭，避免光标被宠物画布抢走）。
let windowForward = true;
// 用户是否仍按住拖拽；松手后的收势期间为 false，让整屏 shape 仍能穿透。
// Whether the user is still holding the drag; false while settling so the fullscreen shape passes events through.
let dragActive = false;
// 收势期间用于命中判断的贴身矩形（此时 petBounds 是全屏 shape）。
// Tight rect used for hit testing while settling, when petBounds is the fullscreen shape.
let releaseRect = null;
let hidden = false;
let cursorTimer = null;
let lastCursor = null;
let dragMode = false;
// 窗口本身固定为整屏且从不 resize/move；用 setShape 裁剪出可见且可交互的贴身区域。
let displayBounds = null;
let petBounds = null;
let lastShapeRect = null;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.atlas': 'text/plain; charset=utf-8',
  '.png': 'image/png',
};

// 默认配置集中在这里；config.json 里未提供的字段自动回退。
// Defaults live here; missing config.json fields fall back automatically.
const DEFAULT_CONFIG = {
  // 调试模式仅限开发版；打包版即使 config.json 里写了 true 也会在 loadConfig 里强制关闭。
  debug: false,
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
};

// 每个手感参数允许的范围；缺字段或非法值回退到 DEFAULT_CONFIG.hangDrag。
const HANG_DRAG_LIMITS = {
  longPressMs: [50, 1000],
  dragFactor: [0.2, 2],
  lift: [0, 120],
  gravity: [100, 4000],
  bounce: [0, 0.8],
  liftSmooth: [1, 40],
  releaseFade: [0, 1],
  physicsStrength: [1, 200],
  physicsDamping: [0.5, 0.995],
  physicsInertia: [0, 2],
  physicsGravity: [-20, 20],
  physicsMass: [0.2, 5],
};

function loadConfig() {
  const config = {
    ...DEFAULT_CONFIG,
    clickReactionWeights: { ...DEFAULT_CONFIG.clickReactionWeights },
    hangDrag: { ...DEFAULT_CONFIG.hangDrag },
  };
  const configPath = path.join(APP_ROOT, 'config.json');
  try {
    if (!fs.existsSync(configPath)) return config;
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return config;

    Object.assign(config, raw);

    // 打包版禁用调试模式，防止随 config.json 带到分发版本里。
    // Debug mode is development-only and is forcibly disabled in bundled builds.
    config.debug = !isBundled && raw.debug === true;

    if (Number.isFinite(raw.walkSpeed) && raw.walkSpeed > 0) {
      config.walkSpeed = raw.walkSpeed;
    } else {
      config.walkSpeed = DEFAULT_CONFIG.walkSpeed;
    }

    if (Number.isFinite(raw.walkAnimationScale) && raw.walkAnimationScale > 0) {
      config.walkAnimationScale = raw.walkAnimationScale;
    } else {
      config.walkAnimationScale = DEFAULT_CONFIG.walkAnimationScale;
    }

    if (raw.clickReactionWeights && typeof raw.clickReactionWeights === 'object') {
      const weights = {};
      for (const [name, value] of Object.entries(raw.clickReactionWeights)) {
        if (Number.isFinite(value) && value > 0) weights[name] = value;
      }
      if (Object.keys(weights).length) config.clickReactionWeights = weights;
      else config.clickReactionWeights = { ...DEFAULT_CONFIG.clickReactionWeights };
    }

    const hangDrag = raw.hangDrag && typeof raw.hangDrag === 'object' ? raw.hangDrag : {};
    for (const [key, [min, max]] of Object.entries(HANG_DRAG_LIMITS)) {
      const value = hangDrag[key];
      config.hangDrag[key] = Number.isFinite(value)
        ? Math.min(max, Math.max(min, value))
        : DEFAULT_CONFIG.hangDrag[key];
    }
    return config;
  } catch (error) {
    console.warn('[config] failed to load config.json, using defaults:', error.message);
    return config;
  }
}

// 用户设置单独存放，和开发者用的 config.json 分开；删除 settings.json 即回到默认大小与首次语言检测。
// 打包版放在二级 app/ 根（与真正的 Electron exe 同级），开发版放在项目根。
// User settings live apart from developer-facing config.json; deleting settings.json resets size and re-detects language.
const exeDir = path.dirname(process.execPath);
const isBundled = path.resolve(app.getAppPath(), '..', '..') === exeDir;
const SETTINGS_PATH = path.join(isBundled ? exeDir : APP_ROOT, 'settings.json');
const DEFAULT_SETTINGS = { sizeScale: 1, language: 'en-US', walkSpeedMultiplier: 1, eyeTracking: true };
const SIZE_SCALE_MIN = 0.5;
const SIZE_SCALE_MAX = 1.5;
const WALK_SPEED_MULTIPLIER_MIN = 0.25;
const WALK_SPEED_MULTIPLIER_MAX = 1.75;

const STRINGS = {
  'zh-CN': {
    panelTitle: 'Moomin 设置',
    alwaysOnTop: '始终置顶',
    clickThrough: '鼠标穿透',
    eyeTracking: '眼睛跟随鼠标',
    backToCorner: '回到右下角',
    settings: '设置…',
    reload: '重新加载',
    quit: '退出',
    hide: '隐藏 Moomin',
    show: '显示 Moomin',
  },
  'en-US': {
    panelTitle: 'Moomin Settings',
    alwaysOnTop: 'Always on Top',
    clickThrough: 'Click Through',
    eyeTracking: 'Eyes Follow Cursor',
    backToCorner: 'Back to Bottom Right',
    settings: 'Settings…',
    reload: 'Reload',
    quit: 'Quit',
    hide: 'Hide Moomin',
    show: 'Show Moomin',
  },
};

function t(key) {
  const table = STRINGS[settings.language] || STRINGS['en-US'];
  return table[key] || key;
}

function clampSizeScale(value) {
  const scale = Number(value);
  if (!Number.isFinite(scale)) return DEFAULT_SETTINGS.sizeScale;
  return Math.min(SIZE_SCALE_MAX, Math.max(SIZE_SCALE_MIN, scale));
}

function clampWalkSpeedMultiplier(value) {
  const multiplier = Number(value);
  if (!Number.isFinite(multiplier)) return DEFAULT_SETTINGS.walkSpeedMultiplier;
  return Math.min(WALK_SPEED_MULTIPLIER_MAX, Math.max(WALK_SPEED_MULTIPLIER_MIN, multiplier));
}

function normalizeLanguage(value) {
  return value === 'zh-CN' || value === 'en-US' ? value : null;
}

// 只在首次启动时检测系统语言：中文（含繁体）用中文，其余用英文。
// Detect system language only on first launch: Chinese (incl. traditional) -> Chinese, else English.
function detectLanguage() {
  try {
    // getLocale() 在部分 Windows 环境返回空串，改用系统首选语言列表更可靠。
    // getLocale() can be empty on some Windows setups; prefer the OS language list.
    const preferred = typeof app.getPreferredSystemLanguages === 'function'
      ? app.getPreferredSystemLanguages()
      : [app.getLocale()];
    const isChinese = preferred.some((lang) => String(lang).toLowerCase().startsWith('zh'));
    return isChinese ? 'zh-CN' : 'en-US';
  } catch {
    return 'en-US';
  }
}

function loadSettings() {
  try {
    if (!fs.existsSync(SETTINGS_PATH)) {
      const initial = {
        sizeScale: DEFAULT_SETTINGS.sizeScale,
        language: detectLanguage(),
        walkSpeedMultiplier: DEFAULT_SETTINGS.walkSpeedMultiplier,
        eyeTracking: DEFAULT_SETTINGS.eyeTracking,
      };
      saveSettings(initial);
      return initial;
    }
    const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    const savedLanguage = normalizeLanguage(raw && raw.language);
    const loaded = {
      sizeScale: clampSizeScale(raw && raw.sizeScale),
      language: savedLanguage || detectLanguage(),
      walkSpeedMultiplier: clampWalkSpeedMultiplier(raw && raw.walkSpeedMultiplier),
      eyeTracking: typeof (raw && raw.eyeTracking) === 'boolean'
        ? raw.eyeTracking
        : DEFAULT_SETTINGS.eyeTracking,
    };
    // 首次检测的结果补写回文件，避免每次启动都重新检测。
    if (!savedLanguage) saveSettings(loaded);
    return loaded;
  } catch (error) {
    console.warn('[settings] failed to load settings.json, using defaults:', error.message);
    return {
      sizeScale: DEFAULT_SETTINGS.sizeScale,
      language: detectLanguage(),
      walkSpeedMultiplier: DEFAULT_SETTINGS.walkSpeedMultiplier,
      eyeTracking: DEFAULT_SETTINGS.eyeTracking,
    };
  }
}

function saveSettings(next) {
  try {
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(next, null, 2) + '\n');
  } catch (error) {
    console.warn('[settings] failed to save settings.json:', error.message);
  }
}

let settings = loadSettings();

function safeResolve(url) {
  const parsed = new URL(url);
  const pathname = decodeURIComponent(parsed.pathname || '/');
  const relative = pathname.replace(/^[/\\]+/, '') || 'index.html';
  const resolved = path.resolve(APP_ROOT, relative);
  if (resolved !== APP_ROOT && !resolved.startsWith(APP_ROOT + path.sep)) return null;
  return resolved;
}

function registerProtocol() {
  protocol.handle('pet', async (request) => {
    const filePath = safeResolve(request.url);
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return new Response('Not found', { status: 404 });
    }
    const data = fs.readFileSync(filePath);
    return new Response(data, {
      status: 200,
      headers: { 'content-type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream' },
    });
  });
}

// 用 setShape 控制窗口中真正绘制并接收鼠标的区域，窗口尺寸/位置恒定不变，
// 因此拖拽展开与缩回都不会触发 Windows 透明窗口 resize 的闪烁。
// setShape rects 是相对窗口左上角（这里窗口与 displayBounds 重合）的 DIP 坐标。
function setPetShape(rect, fullscreen = false) {
  if (!win || win.isDestroyed() || !displayBounds) return;
  const bounds = win.getBounds();
  const content = win.getContentBounds();
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const shape = fullscreen
    ? { ...content }
    : {
        x: Math.min(Math.max(Math.round(rect.x), content.x), content.x + content.width - width),
        y: Math.min(Math.max(Math.round(rect.y), content.y), content.y + content.height - height),
        width,
        height,
      };
  const local = {
    x: Math.round(shape.x - bounds.x),
    y: Math.round(shape.y - bounds.y),
    width: shape.width,
    height: shape.height,
  };
  if (lastShapeRect && lastShapeRect.x === local.x && lastShapeRect.y === local.y
    && lastShapeRect.width === local.width && lastShapeRect.height === local.height) return;
  lastShapeRect = local;
  petBounds = shape;
  dragMode = fullscreen;
  win.setShape([local]);
  win.webContents.send('pet:shape', {
    display: content,
    content,
    bounds: petBounds,
    // 宠物自身尺寸（已乘 sizeScale），拖拽放开 shape 时也能知道收回来该多大。
    size: { width: windowWidth, height: windowHeight },
    fullscreen,
  });
}

function resetPosition() {
  const area = screen.getPrimaryDisplay().workArea;
  setPetShape({
    x: area.x + area.width - windowWidth - 24,
    y: area.y + area.height - windowHeight - 24,
    width: windowWidth,
    height: windowHeight,
  });
}

function buildMenu() {
  return Menu.buildFromTemplate([
    {
      label: t('alwaysOnTop'),
      type: 'checkbox',
      checked: win.isAlwaysOnTop(),
      click: (item) => win.setAlwaysOnTop(item.checked, 'floating'),
    },
    {
      label: t('clickThrough'),
      type: 'checkbox',
      checked: clickThrough,
      click: (item) => setClickThrough(item.checked),
    },
    {
      label: t('eyeTracking'),
      type: 'checkbox',
      checked: settings.eyeTracking,
      click: (item) => setEyeTracking(item.checked),
    },
    { type: 'separator' },
    { label: t('backToCorner'), click: resetPosition },
    { label: t('settings'), click: openSettings },
    { label: t('reload'), click: () => win.reload() },
    { type: 'separator' },
    { label: t('quit'), click: () => app.quit() },
  ]);
}

// setShape 建立的窗口区域会被 Chromium 在 show()/页面加载后重置；重新应用一次，
// 避免 region 丢失后整屏透明层重新变成一块挡住所有窗口的 topmost 玻璃。
// Chromium can reset the window region on show/load; reapply it so the layer never blocks other windows again.
function reapplyShape() {
  if (!win || win.isDestroyed() || !petBounds) return;
  lastShapeRect = null;
  setPetShape(petBounds, dragMode);
}

function isInsidePet(point, rect = petBounds) {
  if (!rect || !point) return false;
  return point.x >= rect.x && point.x < rect.x + rect.width
    && point.y >= rect.y && point.y < rect.y + rect.height;
}

// 光标离开宠物区域就让整个窗口穿透；Windows 上的 WS_EX_TRANSPARENT 同时让 Chrome 的
// 窗口遮挡检测忽略本窗口，下面的浏览器不会被判定为「被完全遮挡」而停止绘制网页。
// Pass all mouse events through when the cursor leaves the pet; WS_EX_TRANSPARENT also makes
// Chrome's window occlusion tracker ignore this layer, so web pages keep rendering.
function updateWindowHitTest(point) {
  if (!win || win.isDestroyed()) return;
  // 设置窗口打开时宠物层保持穿透，避免与设置窗口争抢光标或挡在其上方。
  // Keep the pet layer click-through while Settings is open so it never steals the cursor.
  const settingsOpen = Boolean(settingsWin && !settingsWin.isDestroyed());
  const interactive = !clickThrough && !hidden && !settingsOpen
    && (dragActive || isInsidePet(point, releaseRect || petBounds));
  // 设置窗口打开时不再转发鼠标事件，否则宠物画布的 cursor:grab 会和设置窗口光标争抢而闪烁。
  // Stop forwarding mouse moves while Settings is open so the pet canvas cursor can't fight it.
  const forward = !settingsOpen;
  if (interactive === windowInteractive && forward === windowForward) return;
  windowInteractive = interactive;
  windowForward = forward;
  win.setIgnoreMouseEvents(!interactive, { forward });
}

function setClickThrough(enabled) {
  clickThrough = enabled;
  updateWindowHitTest(screen.getCursorScreenPoint());
}

// 眼睛跟随鼠标开关：持久化并通知渲染层；坐标采样也会随之跳过以省 IPC。
// Toggle eye tracking: persist and notify the renderer; cursor sampling stops when off.
function setEyeTracking(enabled) {
  const next = Boolean(enabled);
  if (next === settings.eyeTracking) return;
  settings = { ...settings, eyeTracking: next };
  saveSettings(settings);
  if (win && !win.isDestroyed()) win.webContents.send('pet:eye-tracking-changed', next);
}

// 显示/隐藏状态由右键菜单和全局快捷键共用。
// Show/hide state is shared by the tray menu and the global shortcut.
function setHidden(value) {
  hidden = value;
  if (!win || win.isDestroyed()) return;
  if (hidden) win.hide();
  else {
    win.show();
    // 某些 Windows 版本 show() 会重置窗口区域，重新应用当前 shape。
    if (petBounds) reapplyShape();
  }
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: hidden ? t('show') : t('hide'), click: () => setHidden(!hidden) },
    { type: 'separator' },
    {
      label: t('alwaysOnTop'),
      type: 'checkbox',
      checked: win ? win.isAlwaysOnTop() : true,
      click: (item) => win && win.setAlwaysOnTop(item.checked, 'floating'),
    },
    {
      label: t('clickThrough'),
      type: 'checkbox',
      checked: clickThrough,
      click: (item) => setClickThrough(item.checked),
    },
    {
      label: t('eyeTracking'),
      type: 'checkbox',
      checked: settings.eyeTracking,
      click: (item) => setEyeTracking(item.checked),
    },
    { type: 'separator' },
    {
      label: t('backToCorner'),
      click: () => {
        setHidden(false);
        resetPosition();
      },
    },
    { label: t('settings'), click: openSettings },
    { label: t('reload'), click: () => win && win.reload() },
    { type: 'separator' },
    { label: t('quit'), click: () => app.quit() },
  ]);
}

function createTray() {
  // 托盘图标来自渲染截图裁出的头部，放在 assets/tray.png。
  // The tray icon is the cropped head from the rendered pet, stored at assets/tray.png.
  const icon = nativeImage.createFromPath(path.join(APP_ROOT, 'assets', 'tray.png'));
  tray = new Tray(icon);
  tray.setToolTip('Moomin Pet');
  tray.on('click', () => tray.popUpContextMenu(buildTrayMenu()));
  tray.on('right-click', () => tray.popUpContextMenu(buildTrayMenu()));
}

function registerShortcuts() {
  globalShortcut.register('Ctrl+Alt+M', () => setClickThrough(!clickThrough));
  globalShortcut.register('Ctrl+Alt+H', () => setHidden(!hidden));
}

// 定时采样全局鼠标位置，换算成相对宠物窗口左上角的 CSS 坐标发给渲染层。
// 窗口自动散步时即使鼠标不动，相对坐标也会随窗口移动变化，因此每帧重新计算。
// Sample the global cursor and send coordinates relative to the pet window to the renderer.
function startCursorTracking() {
  if (cursorTimer) return;
  cursorTimer = setInterval(() => {
    if (!win || win.isDestroyed() || hidden) {
      updateWindowHitTest(null);
      return;
    }
    const point = screen.getCursorScreenPoint();
    // 交互穿透的判断不依赖眼睛追踪开关，必须每帧都跑。
    // Hit-test state must be updated regardless of the eye tracking setting.
    updateWindowHitTest(point);
    if (!settings.eyeTracking) return;
    const bounds = win.getContentBounds();
    const x = Math.round(point.x - bounds.x);
    const y = Math.round(point.y - bounds.y);
    if (lastCursor && lastCursor.x === x && lastCursor.y === y) return;
    lastCursor = { x, y };
    win.webContents.send('pet:cursor', x, y);
  }, 33);
}

function createWindow() {
  // 窗口固定覆盖主显示器工作区，之后永不 resize/move；setShape 负责裁出贴身区域。
  const area = screen.getPrimaryDisplay().workArea;
  displayBounds = { ...area };
  win = new BrowserWindow({
    x: displayBounds.x,
    y: displayBounds.y,
    width: displayBounds.width,
    height: displayBounds.height,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    // 禁用厚边框并拦截 resize，防止高 DPI 下拖拽时窗口被系统放大。
    // Disable thick frame and resize to stop Windows from growing the window on scaled displays.
    thickFrame: false,
    alwaysOnTop: true,
    hasShadow: false,
    // 窗口是整屏大小的透明层，任务栏不再显示它（托盘图标是唯一入口）。
    // The window is a fullscreen transparent layer; keep it out of the taskbar.
    skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(APP_ROOT, 'js', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.on('will-resize', (event) => event.preventDefault());
  win.on('show', reapplyShape);
  win.webContents.on('did-finish-load', reapplyShape);
  win.setAlwaysOnTop(true, 'floating');
  resetPosition();
  updateWindowHitTest(screen.getCursorScreenPoint());
  Menu.setApplicationMenu(null);
  win.loadURL('pet://pet/index.html');

  if (process.env.MOOMIN_DEBUG === '1') {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  if (process.env.MOOMIN_DEBUG === '1') {
    win.webContents.on('console-message', (_event, ...args) => {
      const details = typeof args[0] === 'object' ? args[0] : null;
      console.log('[renderer]', details ? details.message : args[1]);
    });
  }

  win.on('closed', () => { win = null; });
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.focus();
    return;
  }
  settingsWin = new BrowserWindow({
    width: 400,
    height: 430,
    resizable: false,
    maximizable: false,
    alwaysOnTop: true,
    title: t('panelTitle'),
    webPreferences: {
      preload: path.join(APP_ROOT, 'js', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  settingsWin.setMenu(null);
  settingsWin.setAlwaysOnTop(true, 'floating');
  settingsWin.loadURL('pet://pet/settings.html');
  settingsWin.on('closed', () => {
    settingsWin = null;
    updateWindowHitTest(screen.getCursorScreenPoint());
  });
  updateWindowHitTest(screen.getCursorScreenPoint());
}

// 设置页按实际内容高度调整窗口，保证所有设置项和底部按钮一次显示完整。
// Fit the settings window to its rendered content so nothing is clipped.
ipcMain.on('pet:settings-fit', (event, height) => {
  if (!settingsWin || settingsWin.isDestroyed() || event.sender !== settingsWin.webContents) return;
  const raw = Number(height);
  if (!Number.isFinite(raw)) return;
  const next = Math.max(240, Math.min(900, Math.round(raw)));
  const [width, current] = settingsWin.getContentSize();
  if (next === current) return;
  settingsWin.setContentSize(width, next);
});

// 用户缩放：保持窗口中心，显式改尺寸并通知渲染层重新适配相机。
// 普通 resize 事件不重算 zoom，避免拖拽放大；这里只在用户主动改大小时触发。
function applySizeScale() {
  if (!win || win.isDestroyed() || !baseSize || dragMode) return;
  const width = Math.max(1, Math.round(baseSize.width * settings.sizeScale));
  const height = Math.max(1, Math.round(baseSize.height * settings.sizeScale));
  if (width === windowWidth && height === windowHeight) return;

  const centerX = (petBounds || displayBounds).x + (petBounds || displayBounds).width / 2;
  const centerY = (petBounds || displayBounds).y + (petBounds || displayBounds).height / 2;
  windowWidth = width;
  windowHeight = height;

  const area = screen.getDisplayMatching({ x: centerX, y: centerY, width: 1, height: 1 }).workArea;
  const x = Math.min(Math.max(Math.round(centerX - width / 2), area.x), area.x + area.width - width);
  const y = Math.min(Math.max(Math.round(centerY - height / 2), area.y), area.y + area.height - height);
  setPetShape({ x, y, width, height });
  win.webContents.send('pet:size-changed');
}

app.whenReady().then(() => {
  registerProtocol();
  createWindow();
  createTray();
  registerShortcuts();
  startCursorTracking();
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (cursorTimer) clearInterval(cursorTimer);
  if (tray && !tray.isDestroyed()) tray.destroy();
});

ipcMain.handle('pet:get-config', () => loadConfig());

// 拖拽开始：只放开 setShape 到整个显示器，窗口本身不变，相机 zoom 不变，完全没有 resize 闪烁。
// 返回展开前后的贴身 bounds，渲染层据此保持挂点的屏幕坐标不跳变。
ipcMain.handle('pet:begin-drag-mode', () => {
  if (!win || win.isDestroyed() || !petBounds) return null;
  const old = { ...petBounds };
  dragActive = true;
  releaseRect = null;
  setPetShape(displayBounds, true);
  return { old, now: { ...petBounds }, display: win.getContentBounds() };
});

// 松手但身体还在甩：shape 暂不收回，只把命中判断切回贴身矩形，
// 这样收势期间既不会裁掉身体，也不会整屏拦截鼠标。
// On release while the body is still swinging, keep the fullscreen shape but switch
// hit testing back to the tight rect, so nothing is clipped and nothing is blocked.
ipcMain.on('pet:drag-settling', (_event, anchorX, anchorY, pivotOffsetX, pivotOffsetY) => {
  if (!win || win.isDestroyed()) return;
  dragActive = false;
  releaseRect = {
    x: anchorX - pivotOffsetX,
    y: anchorY - pivotOffsetY,
    width: baseSize ? Math.max(1, Math.round(baseSize.width * settings.sizeScale)) : windowWidth,
    height: baseSize ? Math.max(1, Math.round(baseSize.height * settings.sizeScale)) : windowHeight,
  };
  updateWindowHitTest(screen.getCursorScreenPoint());
});

// 拖拽结束：恢复贴身 shape，并按挂点当前屏幕位置定位，使缩小瞬间角色屏幕位置不跳变。
ipcMain.handle('pet:end-drag-mode', (_event, anchorX, anchorY, pivotOffsetX, pivotOffsetY) => {
  if (!win || win.isDestroyed()) return null;
  dragActive = false;
  releaseRect = null;
  const width = baseSize ? Math.max(1, Math.round(baseSize.width * settings.sizeScale)) : windowWidth;
  const height = baseSize ? Math.max(1, Math.round(baseSize.height * settings.sizeScale)) : windowHeight;
  windowWidth = width;
  windowHeight = height;
  setPetShape({
    x: anchorX - pivotOffsetX,
    y: anchorY - pivotOffsetY,
    width,
    height,
  });
  updateWindowHitTest(screen.getCursorScreenPoint());
  return { now: { ...petBounds } };
});

ipcMain.on('pet:drag', (_event, dx, dy) => {
  // 拖拽放开了 shape，窗口区域由渲染层直接移动挂点跟随鼠标。
  if (!win || win.isDestroyed() || clickThrough || dragMode || !petBounds) return;
  const nextX = Math.round(petBounds.x + dx);
  const nextY = Math.round(petBounds.y + dy);
  if (nextX === petBounds.x && nextY === petBounds.y) return;
  setPetShape({ ...petBounds, x: nextX, y: nextY });
});

// 自动散步用独立 IPC：即使鼠标穿透也仍然移动，并限制在工作区内。
// Auto-walk uses its own IPC: it still moves with click-through on and stays inside the work area.
ipcMain.on('pet:move', (_event, dx) => {
  if (!win || win.isDestroyed() || !petBounds) return;
  const area = screen.getPrimaryDisplay().workArea;
  const minX = area.x;
  const maxX = area.x + area.width - petBounds.width;
  let nextX = Math.round(petBounds.x + dx);
  let edge = 'none';
  if (nextX <= minX) {
    nextX = minX;
    edge = 'left';
  } else if (nextX >= maxX) {
    nextX = maxX;
    edge = 'right';
  }
  if (nextX !== petBounds.x) setPetShape({ ...petBounds, x: nextX });
  if (edge !== 'none') win.webContents.send('pet:edge', edge);
});

ipcMain.on('pet:resize', (_event, width, height) => {
  if (!win || win.isDestroyed()) return;
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  // 渲染层上报的是未缩放的基准尺寸，主进程统一乘用户设置的 sizeScale。
  // Renderer reports the unscaled base size; main applies the user's sizeScale.
  baseSize = { width: w, height: h };
  windowWidth = Math.max(1, Math.round(w * settings.sizeScale));
  windowHeight = Math.max(1, Math.round(h * settings.sizeScale));
  // 强制重新发送 pet:shape：重新加载时早到的 shape 可能被渲染层在骨架就绪前丢掉，
  // 若位置没变又被 setPetShape 缓存跳过，相机就不会重新适配，只显示一小块身体。
  // Force a fresh pet:shape after reload; otherwise a cached identical rect skips the event
  // and the camera never refits once the skeleton is ready.
  lastShapeRect = null;
  resetPosition();
});

ipcMain.on('pet:menu', () => {
  if (!win || win.isDestroyed()) return;
  buildMenu().popup({ window: win });
});

ipcMain.handle('pet:get-settings', () => ({ ...settings }));

ipcMain.on('pet:set-size', (_event, scale) => {
  const next = clampSizeScale(scale);
  if (next === settings.sizeScale) return;
  settings = { ...settings, sizeScale: next };
  saveSettings(settings);
  applySizeScale();
});

ipcMain.on('pet:reset-size', () => {
  if (settings.sizeScale === DEFAULT_SETTINGS.sizeScale) return;
  settings = { ...settings, sizeScale: DEFAULT_SETTINGS.sizeScale };
  saveSettings(settings);
  applySizeScale();
});

ipcMain.on('pet:set-language', (_event, language) => {
  const next = normalizeLanguage(language) || 'en-US';
  if (next === settings.language) return;
  settings = { ...settings, language: next };
  saveSettings(settings);
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.setTitle(t('panelTitle'));
});

ipcMain.on('pet:set-walk-speed', (_event, multiplier) => {
  const next = clampWalkSpeedMultiplier(multiplier);
  if (next === settings.walkSpeedMultiplier) return;
  settings = { ...settings, walkSpeedMultiplier: next };
  saveSettings(settings);
  if (win && !win.isDestroyed()) win.webContents.send('pet:walk-speed-changed', next);
});

ipcMain.on('pet:reset-walk-speed', () => {
  const next = DEFAULT_SETTINGS.walkSpeedMultiplier;
  if (next === settings.walkSpeedMultiplier) return;
  settings = { ...settings, walkSpeedMultiplier: next };
  saveSettings(settings);
  if (win && !win.isDestroyed()) win.webContents.send('pet:walk-speed-changed', next);
});
