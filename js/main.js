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
let clickThrough = false;
let hidden = false;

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
  walkSpeed: 34,
  clickReactionWeights: { hop: 3, greet: 7 },
};

function loadConfig() {
  const config = { ...DEFAULT_CONFIG, clickReactionWeights: { ...DEFAULT_CONFIG.clickReactionWeights } };
  const configPath = path.join(APP_ROOT, 'config.json');
  try {
    if (!fs.existsSync(configPath)) return config;
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return config;

    Object.assign(config, raw);

    if (Number.isFinite(raw.walkSpeed) && raw.walkSpeed > 0) {
      config.walkSpeed = raw.walkSpeed;
    } else {
      config.walkSpeed = DEFAULT_CONFIG.walkSpeed;
    }

    if (raw.clickReactionWeights && typeof raw.clickReactionWeights === 'object') {
      const weights = {};
      for (const [name, value] of Object.entries(raw.clickReactionWeights)) {
        if (Number.isFinite(value) && value > 0) weights[name] = value;
      }
      if (Object.keys(weights).length) config.clickReactionWeights = weights;
      else config.clickReactionWeights = { ...DEFAULT_CONFIG.clickReactionWeights };
    }
    return config;
  } catch (error) {
    console.warn('[config] failed to load config.json, using defaults:', error.message);
    return config;
  }
}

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

function resetPosition() {
  const area = screen.getPrimaryDisplay().workArea;
  win.setPosition(
    area.x + area.width - windowWidth - 24,
    area.y + area.height - windowHeight - 24
  );
}

function buildMenu() {
  return Menu.buildFromTemplate([
    {
      label: '始终置顶',
      type: 'checkbox',
      checked: win.isAlwaysOnTop(),
      click: (item) => win.setAlwaysOnTop(item.checked, 'floating'),
    },
    {
      label: '鼠标穿透',
      type: 'checkbox',
      checked: clickThrough,
      click: (item) => setClickThrough(item.checked),
    },
    { type: 'separator' },
    { label: '回到右下角', click: resetPosition },
    { label: '重新加载', click: () => win.reload() },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]);
}

function setClickThrough(enabled) {
  clickThrough = enabled;
  if (win) win.setIgnoreMouseEvents(enabled, { forward: true });
}

// 显示/隐藏状态由右键菜单和全局快捷键共用。
// Show/hide state is shared by the tray menu and the global shortcut.
function setHidden(value) {
  hidden = value;
  if (!win || win.isDestroyed()) return;
  if (hidden) win.hide();
  else win.show();
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: hidden ? '显示 Moomin' : '隐藏 Moomin', click: () => setHidden(!hidden) },
    { type: 'separator' },
    {
      label: '始终置顶',
      type: 'checkbox',
      checked: win ? win.isAlwaysOnTop() : true,
      click: (item) => win && win.setAlwaysOnTop(item.checked, 'floating'),
    },
    {
      label: '鼠标穿透',
      type: 'checkbox',
      checked: clickThrough,
      click: (item) => setClickThrough(item.checked),
    },
    { type: 'separator' },
    {
      label: '回到右下角',
      click: () => {
        setHidden(false);
        resetPosition();
      },
    },
    { label: '重新加载', click: () => win && win.reload() },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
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

function createWindow() {
  win = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    // 禁用厚边框并拦截 resize，防止高 DPI 下拖拽时窗口被系统放大。
    // Disable thick frame and resize to stop Windows from growing the window on scaled displays.
    thickFrame: false,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(APP_ROOT, 'js', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.on('will-resize', (event) => event.preventDefault());
  win.setAlwaysOnTop(true, 'floating');
  resetPosition();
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

app.whenReady().then(() => {
  registerProtocol();
  createWindow();
  createTray();
  registerShortcuts();
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (tray && !tray.isDestroyed()) tray.destroy();
});

ipcMain.handle('pet:get-config', () => loadConfig());

ipcMain.on('pet:drag', (_event, dx, dy) => {
  if (!win || win.isDestroyed() || clickThrough) return;
  const [x, y] = win.getPosition();
  const nextX = Math.round(x + dx);
  const nextY = Math.round(y + dy);
  if (nextX === x && nextY === y) return;
  // 用 setBounds 在移动时同时固定尺寸；高 DPI 下单独 setPosition 每次可能让窗口增大 1-2px。
  // Pin size while moving; setPosition alone can grow the window by 1-2px per call on scaled screens.
  win.setBounds({ x: nextX, y: nextY, width: windowWidth, height: windowHeight });
});

// 自动散步用独立 IPC：即使鼠标穿透也仍然移动，并限制在工作区内。
// Auto-walk uses its own IPC: it still moves with click-through on and stays inside the work area.
ipcMain.on('pet:move', (_event, dx) => {
  if (!win || win.isDestroyed()) return;
  const [x, y] = win.getPosition();
  const area = screen.getPrimaryDisplay().workArea;
  const minX = area.x;
  const maxX = area.x + area.width - windowWidth;
  let nextX = Math.round(x + dx);
  let edge = 'none';
  if (nextX <= minX) {
    nextX = minX;
    edge = 'left';
  } else if (nextX >= maxX) {
    nextX = maxX;
    edge = 'right';
  }
  if (nextX !== x) {
    win.setBounds({ x: nextX, y, width: windowWidth, height: windowHeight });
  }
  if (edge !== 'none') win.webContents.send('pet:edge', edge);
});

ipcMain.on('pet:resize', (_event, width, height) => {
  if (!win || win.isDestroyed()) return;
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (w === windowWidth && h === windowHeight) return;
  win.setContentSize(w, h);
  const bounds = win.getBounds();
  windowWidth = bounds.width;
  windowHeight = bounds.height;
  resetPosition();
});

ipcMain.on('pet:menu', () => {
  if (!win || win.isDestroyed()) return;
  buildMenu().popup({ window: win });
});
