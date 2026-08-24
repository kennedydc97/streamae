const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("streamae", {
  listSources: () => ipcRenderer.invoke("sources:list"),
  selectSource: (id) => ipcRenderer.invoke("sources:select", id),
  setAudioMode: (enabled) => ipcRenderer.invoke("sources:audio-mode", enabled),
  startLoopback: (options) => ipcRenderer.invoke("loopback:start", options),
  stopLoopback: () => ipcRenderer.invoke("loopback:stop"),
  listAudioSessions: () => ipcRenderer.invoke("loopback:sessions"),
  onLoopbackPcm: (handler) => {
    const listener = (_event, chunk) => handler(chunk);
    ipcRenderer.on("loopback:pcm", listener);
    return () => ipcRenderer.removeListener("loopback:pcm", listener);
  },
  copyText: (text) => ipcRenderer.invoke("clipboard:write", text),
  openUrl: (url) => ipcRenderer.invoke("open:url", url),
  hostToken: () => ipcRenderer.invoke("host:token"),
});
