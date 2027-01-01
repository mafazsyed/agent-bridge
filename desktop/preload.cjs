const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bridgeViewer', Object.freeze({
  overview: () => ipcRenderer.invoke('viewer:overview'),
  action: (action, args = {}) => ipcRenderer.invoke('viewer:action', action, args),
  folder: () => ipcRenderer.invoke('viewer:folder'),
  separate: () => ipcRenderer.invoke('viewer:separate'),
  detail: (runId, count) => ipcRenderer.invoke('viewer:detail', runId, count),
  host: runId => ipcRenderer.invoke('viewer:host',runId),
  debate: id => ipcRenderer.invoke('viewer:debate',id),
  popOut: runId => ipcRenderer.invoke('viewer:pop-out', runId),
  copy: text => ipcRenderer.invoke('viewer:copy', text),
  pin: () => ipcRenderer.invoke('viewer:pin'),
  hide: () => ipcRenderer.invoke('viewer:hide'),
  quit: () => ipcRenderer.invoke('viewer:quit'),
  cancel: runId => ipcRenderer.invoke('viewer:cancel', runId),
  preferences: value => ipcRenderer.invoke('viewer:preferences', value),
  subscribe: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('viewer:update', listener);
    return () => ipcRenderer.removeListener('viewer:update', listener);
  },
}));
