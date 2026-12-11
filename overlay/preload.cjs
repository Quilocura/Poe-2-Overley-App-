const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('overlay', {
  hide: () => ipcRenderer.send('overlay:hide'),
  minimize: () => ipcRenderer.send('overlay:min'),
  close: () => ipcRenderer.send('overlay:close'),
  info: () => ipcRenderer.invoke('overlay:info'),
  auth: {
    status: () => ipcRenderer.invoke('auth:status'),
    connect: () => ipcRenderer.invoke('auth:connect'),
    characters: (account) => ipcRenderer.invoke('auth:characters', account),
    build: (payload) => ipcRenderer.invoke('auth:build', payload),
    logout: () => ipcRenderer.invoke('auth:logout')
  },
  ninja: {
    search: (payload) => ipcRenderer.invoke('ninja:search', payload),
    import: (payload) => ipcRenderer.invoke('ninja:import', payload)
  },
  onTab: (callback) => {
    const handler = (_event, tab) => callback(tab)
    ipcRenderer.on('overlay:tab', handler)
    return () => ipcRenderer.removeListener('overlay:tab', handler)
  }
})
