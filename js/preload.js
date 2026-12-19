const { contextBridge, ipcRenderer } = require('electron');

// contextBridge 只暴露必要的安全 IPC，渲染进程保持关闭 Node 集成。
// contextBridge exposes only the required safe IPC calls; nodeIntegration stays disabled.
contextBridge.exposeInMainWorld('petBridge', {
  getConfig: () => ipcRenderer.invoke('pet:get-config'),
  drag: (dx, dy) => ipcRenderer.send('pet:drag', dx, dy),
  move: (dx) => ipcRenderer.send('pet:move', dx),
  resize: (width, height) => ipcRenderer.send('pet:resize', width, height),
  menu: () => ipcRenderer.send('pet:menu'),
  onEdge: (callback) => ipcRenderer.on('pet:edge', (_event, edge) => callback(edge)),
});
