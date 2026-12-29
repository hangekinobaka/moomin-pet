const { contextBridge, ipcRenderer } = require('electron');

// contextBridge 只暴露必要的安全 IPC，渲染进程保持关闭 Node 集成。
// contextBridge exposes only the required safe IPC calls; nodeIntegration stays disabled.
contextBridge.exposeInMainWorld('petBridge', {
  getConfig: () => ipcRenderer.invoke('pet:get-config'),
  getSettings: () => ipcRenderer.invoke('pet:get-settings'),
  setSizeScale: (scale) => ipcRenderer.send('pet:set-size', scale),
  resetSize: () => ipcRenderer.send('pet:reset-size'),
  setLanguage: (language) => ipcRenderer.send('pet:set-language', language),
  setWalkSpeedMultiplier: (multiplier) => ipcRenderer.send('pet:set-walk-speed', multiplier),
  resetWalkSpeed: () => ipcRenderer.send('pet:reset-walk-speed'),
  fitSettingsWindow: (height) => ipcRenderer.send('pet:settings-fit', height),
  onSizeChanged: (callback) => ipcRenderer.on('pet:size-changed', () => callback()),
  onWalkSpeedChanged: (callback) => ipcRenderer.on('pet:walk-speed-changed', (_event, multiplier) => callback(multiplier)),
  drag: (dx, dy) => ipcRenderer.send('pet:drag', dx, dy),
  beginDragMode: () => ipcRenderer.invoke('pet:begin-drag-mode'),
  notifyDragSettling: (anchorX, anchorY, pivotOffsetX, pivotOffsetY) =>
    ipcRenderer.send('pet:drag-settling', anchorX, anchorY, pivotOffsetX, pivotOffsetY),
  endDragMode: (anchorX, anchorY, pivotOffsetX, pivotOffsetY) =>
    ipcRenderer.invoke('pet:end-drag-mode', anchorX, anchorY, pivotOffsetX, pivotOffsetY),
  move: (dx) => ipcRenderer.send('pet:move', dx),
  resize: (width, height) => ipcRenderer.send('pet:resize', width, height),
  menu: () => ipcRenderer.send('pet:menu'),
  onEdge: (callback) => ipcRenderer.on('pet:edge', (_event, edge) => callback(edge)),
  onCursor: (callback) => ipcRenderer.on('pet:cursor', (_event, x, y) => callback(x, y)),
  onShape: (callback) => ipcRenderer.on('pet:shape', (_event, shape) => callback(shape)),
  onEyeTrackingChanged: (callback) => ipcRenderer.on('pet:eye-tracking-changed', (_event, enabled) => callback(enabled)),
});
