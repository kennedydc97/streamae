import { spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = path.join(root, "vendor");
const cloudflaredDest = path.join(vendorDir, "cloudflared.exe");
const CLOUDFLARED_URL =
  "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";

function run(command, args, cwd = root) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit", shell: true, env: process.env });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} saiu com código ${code}`));
    });
    child.on("error", reject);
  });
}

function download(url, dest, hops = 0) {
  return new Promise((resolve, reject) => {
    if (hops > 8) {
      reject(new Error("Muitos redirecionamentos ao baixar o cloudflared."));
      return;
    }
    const file = fs.createWriteStream(dest);
    const fail = (error) => {
      file.close();
      fs.rmSync(dest, { force: true });
      reject(error);
    };
    https
      .get(url, { headers: { "User-Agent": "streamae-dist" } }, (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          file.close();
          fs.rmSync(dest, { force: true });
          const next = new URL(response.headers.location, url).toString();
          download(next, dest, hops + 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          fail(new Error(`Falha ao baixar cloudflared (${status}).`));
          return;
        }
        response.pipe(file);
        file.on("finish", () => file.close(resolve));
        file.on("error", fail);
      })
      .on("error", fail);
  });
}

async function ensureCloudflared() {
  fs.mkdirSync(vendorDir, { recursive: true });
  if (fs.existsSync(cloudflaredDest) && fs.statSync(cloudflaredDest).size > 1_000_000) {
    console.log("cloudflared.exe já está em vendor/");
    return;
  }
  console.log("Baixando cloudflared.exe...");
  await download(CLOUDFLARED_URL, cloudflaredDest);
  const size = fs.statSync(cloudflaredDest).size;
  if (size < 1_000_000) {
    throw new Error("Download do cloudflared parece incompleto.");
  }
  console.log(`cloudflared.exe (${Math.round(size / 1024 / 1024)} MB)`);
}

async function bundleServer() {
  await run("npx", [
    "esbuild",
    "apps/server/src/index.ts",
    "--bundle",
    "--platform=node",
    "--format=cjs",
    "--outfile=apps/server/dist/server.cjs",
    "--external:bufferutil",
    "--external:utf-8-validate",
    "--log-level=info",
  ]);
}

function outputDirName() {
  const preferred = path.join(root, "apps", "host", "release");
  try {
    if (fs.existsSync(preferred)) fs.rmSync(preferred, { recursive: true, force: true });
    return "release";
  } catch {
    console.warn("apps/host/release está em uso; empacotando em apps/host/out");
    const fallback = path.join(root, "apps", "host", "out");
    try {
      if (fs.existsSync(fallback)) fs.rmSync(fallback, { recursive: true, force: true });
    } catch {
      // electron-builder will overwrite what it can
    }
    return "out";
  }
}

process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";

await ensureCloudflared();
await run("npm", ["run", "build", "-w", "@streamae/viewer"]);
await run("npm", ["run", "build", "-w", "@streamae/host"]);
await bundleServer();
const outputDir = outputDirName();
await run(
  "npx",
  ["electron-builder", "--win", "portable", "--publish", "never", `"--config.directories.output=${outputDir}"`],
  path.join(root, "apps", "host"),
);

const exe = path.join(root, "apps", "host", outputDir, "Streamae.exe");
if (!fs.existsSync(exe)) {
  throw new Error(`electron-builder não gerou ${exe}`);
}
console.log(`Pronto: ${exe}`);
