const { contextBridge, ipcRenderer } = require('electron');

// contextBridge 只暴露三个安全的 IPC 调用，渲染进程保持关闭 Node 集成。
// contextBridge exposes only three safe IPC calls; nodeIntegration stays disabled.
contextBridge.exposeInMainWorld('petBridge', {
  drag: (dx, dy) => ipcRenderer.send('pet:drag', dx, dy),
  resize: (width, height) => ipcRenderer.send('pet:resize', width, height),
  menu: () => ipcRenderer.send('pet:menu'),
});
