import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args, extraEnv = {}) {
  return spawn(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: true,
    env: { ...process.env, ...extraEnv },
  });
}

async function waitFor(url, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`Timeout esperando ${url}`);
}

const vite = run("npx", ["vite"]);
await waitFor("http://127.0.0.1:5174");

const electron = run("npx", ["electron", "."], {
  ELECTRON_START_URL: "http://127.0.0.1:5174",
});

const stop = () => {
  vite.kill();
  electron.kill();
};

vite.on("exit", (code) => {
  electron.kill();
  process.exit(code ?? 0);
});
electron.on("exit", (code) => {
  vite.kill();
  process.exit(code ?? 0);
});
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
