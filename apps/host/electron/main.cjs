const { app, BrowserWindow, ipcMain, desktopCapturer, session, clipboard, shell } = require("electron");
const path = require("path");
const os = require("os");
const { startLoopback, stopLoopback, listSessions } = require("./loopback.cjs");

app.setName("Streamae");
app.setPath("userData", path.join(os.tmpdir(), "streamae-host"));
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("enable-usermedia-screen-capturing");

function createWindow() {
  const win = new BrowserWindow({
    width: 540,
    height: 820,
    minWidth: 460,
    minHeight: 640,
    title: "Streamae",
    backgroundColor: "#0e0f12",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  const startUrl = process.env.ELECTRON_START_URL;
  if (startUrl) {
    win.loadURL(startUrl);
  } else {
    win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }
}

let selectedSourceId = null;
let captureAudio = false;

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(
      permission === "media" ||
        permission === "display-capture" ||
        permission === "clipboard-sanitized-write",
    );
  });

  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const sources = await desktopCapturer.getSources({
      types: ["screen", "window"],
    });
    const screen = sources.find((source) => source.id.startsWith("screen:"));
    const chosen =
      sources.find((source) => source.id === selectedSourceId) || screen || sources[0];

    if (!chosen) {
      callback({});
      return;
    }

    const wantsAudio = Boolean(request.audioRequested) || captureAudio;
    if (wantsAudio) {
      // No Windows o loopback só costuma funcionar com fonte de tela, não de janela.
      callback({
        video: screen || chosen,
        audio: "loopback",
      });
      return;
    }

    callback({ video: chosen });
  });

  ipcMain.handle("clipboard:write", (_event, text) => {
    clipboard.writeText(String(text ?? ""));
    return true;
  });

  ipcMain.handle("open:url", async (_event, url) => {
    const value = String(url ?? "");
    if (!/^https?:\/\//.test(value)) return false;
    await shell.openExternal(value);
    return true;
  });

  ipcMain.handle("host:token", () => String(process.env.HOST_TOKEN || ""));

  ipcMain.handle("sources:select", (_event, id) => {
    selectedSourceId = String(id ?? "");
    return true;
  });

  ipcMain.handle("sources:audio-mode", (_event, enabled) => {
    captureAudio = Boolean(enabled);
    return true;
  });

  ipcMain.handle("loopback:start", async (event, options) => startLoopback(event.sender, options || {}));
  ipcMain.handle("loopback:stop", async () => {
    stopLoopback();
    return true;
  });
  ipcMain.handle("loopback:sessions", async () => listSessions());

  ipcMain.handle("sources:list", async () => {
    const sources = await desktopCapturer.getSources({
      types: ["screen", "window"],
      thumbnailSize: { width: 360, height: 220 },
      fetchWindowIcons: true,
    });

    return sources
      .filter((source) => source.name && source.name !== "Streamae")
      .map((source) => ({
        id: source.id,
        name: source.name,
        kind: source.id.startsWith("screen:") ? "screen" : "window",
        thumbnail: source.thumbnail.toDataURL(),
        icon: source.appIcon ? source.appIcon.toDataURL() : null,
      }));
  });

  createWindow();
});

app.on("window-all-closed", () => {
  stopLoopback();
  app.quit();
});
