const { app, BrowserWindow, ipcMain, desktopCapturer, session, clipboard, shell, dialog } = require("electron");
const path = require("path");
const os = require("os");
const { startLoopback, stopLoopback, listSessions } = require("./loopback.cjs");

app.setName("Streamae");
app.setPath("userData", path.join(os.tmpdir(), "streamae-host"));
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("enable-usermedia-screen-capturing");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
// Wide-gamut and HDR desktops were being captured as if they were sRGB, which the viewer shows oversaturated.
app.commandLine.appendSwitch("force-color-profile", "srgb");
// MediaFoundationH264Encoding: the hardware encoder tags full-range frames as TV range, which viewers stretch into neon color.
// AllowWgc*: Windows 11 Graphics Capture returns "Could not start video source" (access denied) for the whole screen, including when the app is run as administrator. DXGI duplication still works.
app.commandLine.appendSwitch(
  "disable-features",
  [
    "MediaFoundationH264Encoding",
    "AllowWgcScreenCapturer",
    "AllowWgcWindowCapturer",
    "AllowWgcScreenZeroHz",
    "AllowWgcWindowZeroHz",
    "WebRtcAllowWgcDesktopCapturer",
    "WebRtcAllowWgcScreenCapturer",
  ].join(","),
);

let mainWindow = null;
let shuttingDown = false;
let serverApi = null;

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);
}

async function requestRendererHangUp() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    await withTimeout(
      mainWindow.webContents.executeJavaScript(
        "window.__streamaeHangUp ? window.__streamaeHangUp() : Promise.resolve()",
      ),
      2500,
    );
  } catch {
    // renderer already gone
  }
}

function loadPackagedServer() {
  const resources = process.resourcesPath;
  process.env.VIEWER_DIST = path.join(resources, "viewer");
  process.env.CLOUDFLARED_BIN = path.join(resources, "cloudflared.exe");
  process.env.TUNNEL = "1";
  return require(path.join(resources, "server.cjs"));
}

async function startPackagedServices() {
  if (!app.isPackaged) return;
  serverApi = loadPackagedServer();
  if (!serverApi?.startServer) {
    throw new Error("O servidor empacotado não exporta startServer.");
  }
  await serverApi.startServer();
}

async function shutdownApp() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await requestRendererHangUp();
    stopLoopback();
    if (serverApi?.stopServer) {
      await withTimeout(serverApi.stopServer(), 3000);
    }
  } finally {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    app.exit(0);
  }
}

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

  win.on("close", (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    void shutdownApp();
  });

  const startUrl = process.env.ELECTRON_START_URL;
  if (startUrl) {
    win.loadURL(startUrl);
  } else {
    win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }

  mainWindow = win;
  return win;
}

let selectedSourceId = null;
let captureAudio = false;

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(
      permission === "media" ||
        permission === "display-capture" ||
        permission === "clipboard-sanitized-write",
    );
  });

  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: { width: 0, height: 0 },
        fetchWindowIcons: false,
      });
      const screen = sources.find((source) => source.id.startsWith("screen:"));
      const chosen = sources.find((source) => source.id === selectedSourceId) || screen || sources[0];
      if (!chosen) {
        callback({});
        return;
      }
      // System audio is captured by the WASAPI helper. Chromium's own loopback
      // makes getDisplayMedia fail on Windows 11 with "Could not start video source".
      callback({ video: chosen });
    } catch {
      callback({});
    }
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

  try {
    await startPackagedServices();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox(
      "Streamae",
      `Não foi possível iniciar o servidor de signaling.\n\n${message}\n\nSe a porta 8787 estiver em uso, feche o outro Streamae e tente de novo.`,
    );
    app.exit(1);
    return;
  }

  createWindow();
});

app.on("before-quit", (event) => {
  if (shuttingDown) return;
  event.preventDefault();
  void shutdownApp();
});

app.on("window-all-closed", () => {
  if (!shuttingDown) {
    void shutdownApp();
  }
});
