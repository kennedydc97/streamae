const { spawn } = require("child_process");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");
const { killProcessTree } = require("./process-tree.cjs");

const CSC = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
const CACHE = path.join(os.tmpdir(), "streamae-loopback");
const NAUDIO_DLL = path.join(CACHE, "NAudio.dll");
const EXE = path.join(CACHE, "streamae-loopback.exe");

function resolveSources() {
  const bundled = [
    path.join(process.resourcesPath || "", "loopback-capture.cs"),
    path.join(process.resourcesPath || "", "process-loopback.cs"),
  ];
  if (bundled.every((file) => fs.existsSync(file))) return bundled;
  return [path.join(__dirname, "loopback-capture.cs"), path.join(__dirname, "process-loopback.cs")];
}

const NAUDIO_URL = "https://www.nuget.org/api/v2/package/NAudio/1.10.0";

let child = null;

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const go = (target) => {
      https
        .get(target, (response) => {
          if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
            go(response.headers.location);
            return;
          }
          if (response.statusCode !== 200) {
            reject(new Error("Falha ao baixar NAudio (" + response.statusCode + ")."));
            return;
          }
          response.pipe(file);
          file.on("finish", () => file.close(resolve));
        })
        .on("error", reject);
    };
    go(url);
  });
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { windowsHide: true });
    let err = "";
    proc.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    proc.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(err || command + " saiu com código " + code));
    });
  });
}

function helperStale() {
  if (!fs.existsSync(EXE) || !fs.existsSync(NAUDIO_DLL)) return true;
  const exeTime = fs.statSync(EXE).mtimeMs;
  return resolveSources().some((file) => fs.existsSync(file) && fs.statSync(file).mtimeMs > exeTime);
}

async function ensureHelper() {
  fs.mkdirSync(CACHE, { recursive: true });
  if (!helperStale()) return;

  if (!fs.existsSync(CSC)) {
    throw new Error("Compilador .NET não encontrado. Não foi possível criar o capturador de áudio.");
  }

  if (!fs.existsSync(NAUDIO_DLL)) {
    const zip = path.join(CACHE, "naudio.zip");
    const extract = path.join(CACHE, "naudio");
    await download(NAUDIO_URL, zip);
    if (fs.existsSync(extract)) fs.rmSync(extract, { recursive: true, force: true });
    await run("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Expand-Archive -Force -Path "${zip}" -DestinationPath "${extract}"`,
    ]);
    const candidate = path.join(extract, "lib", "net35", "NAudio.dll");
    if (!fs.existsSync(candidate)) {
      throw new Error("NAudio.dll não encontrado no pacote.");
    }
    fs.copyFileSync(candidate, NAUDIO_DLL);
  }

  const sources = resolveSources().map((file) => {
    const target = path.join(CACHE, path.basename(file));
    fs.copyFileSync(file, target);
    return target;
  });
  await run(CSC, ["/nologo", "/optimize+", "/t:exe", `/out:${EXE}`, `/r:${NAUDIO_DLL}`, ...sources]);
}

function parseMeta(line) {
  const parts = line.trim().split(/\s+/);
  if (parts[0] !== "STREAMAE_AUDIO" || parts.length < 4) return null;
  return {
    rate: Number(parts[1]),
    channels: Number(parts[2]),
    format: parts[3],
  };
}

function captureArgs(options = {}) {
  if (options.mode === "app" && options.pid) return ["--pid", String(options.pid)];
  if (options.mode === "except" && options.pid) return ["--exclude-pid", String(options.pid)];
  return [];
}

async function listSessions() {
  await ensureHelper();
  return new Promise((resolve, reject) => {
    const proc = spawn(EXE, ["--list"], {
      cwd: CACHE,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    proc.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    proc.on("exit", (code) => {
      if (code !== 0) {
        reject(new Error(err || "Falha ao listar o mixer de áudio."));
        return;
      }
      try {
        resolve(JSON.parse(out || "[]"));
      } catch {
        reject(new Error("Lista de áudio inválida."));
      }
    });
  });
}

async function startLoopback(sender, options = {}) {
  stopLoopback();
  await ensureHelper();

  return new Promise((resolve, reject) => {
    child = spawn(EXE, captureArgs(options), {
      cwd: CACHE,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let settled = false;
    let meta = null;
    let leftover = Buffer.alloc(0);
    const queued = [];

    const sendPcm = (chunk) => {
      if (sender.isDestroyed() || !meta) return;
      const sampleWidth = meta.format === "s16" ? 2 : 4;
      const frame = sampleWidth * Math.max(1, meta.channels || 1);
      const buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const keep = buf.length % frame;
      leftover = keep ? Buffer.from(buf.subarray(buf.length - keep)) : Buffer.alloc(0);
      const aligned = keep ? buf.subarray(0, buf.length - keep) : buf;
      if (aligned.length) sender.send("loopback:pcm", Buffer.from(aligned));
    };

    const finish = (error, nextMeta) => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
        return;
      }
      meta = nextMeta;
      for (const chunk of queued) sendPcm(chunk);
      queued.length = 0;
      resolve(nextMeta);
    };

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("STREAMAE_AUDIO_ERROR")) {
          finish(new Error(line.replace("STREAMAE_AUDIO_ERROR", "").trim()));
          return;
        }
        const parsed = parseMeta(line);
        if (parsed) finish(undefined, parsed);
      }
    });

    child.stdout.on("data", (chunk) => {
      if (!settled || !meta) queued.push(chunk);
      else sendPcm(chunk);
    });

    child.on("error", (error) => finish(error));
    child.on("exit", (code) => {
      child = null;
      finish(new Error("Captura de áudio do sistema encerrou (código " + (code ?? "?") + ")."));
    });

    setTimeout(() => {
      finish(new Error("Timeout ao iniciar a captura WASAPI."));
    }, 15000);
  });
}

function stopLoopback() {
  if (!child) return;
  const current = child;
  child = null;
  killProcessTree(current);
}

module.exports = { startLoopback, stopLoopback, listSessions };
