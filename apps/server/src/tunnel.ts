import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { killProcessTree } from "./process-tree.ts";

const TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

let child: ChildProcess | null = null;

export function tunnelEnabled(): boolean {
  return process.env.TUNNEL === "1" || process.argv.includes("--tunnel");
}

function resourcesPath(): string {
  return (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || "";
}

function resolveCloudflared(): string | undefined {
  const fromEnv = process.env.CLOUDFLARED_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const resources = resourcesPath();
  if (resources) {
    const bundled = path.join(resources, "cloudflared.exe");
    if (fs.existsSync(bundled)) return bundled;
  }
  return undefined;
}

export function startCloudflareTunnel(port: number): Promise<string> {
  stopCloudflareTunnel();

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else if (url) resolve(url);
    };

    console.log("Iniciando túnel HTTPS (Cloudflare)...");
    const bin = resolveCloudflared();
    child = bin
      ? spawn(bin, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(
          "npx",
          ["--yes", "cloudflared", "tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`],
          { shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
        );

    const onData = (buf: Buffer) => {
      const text = buf.toString();
      process.stdout.write(text);
      const match = text.match(TUNNEL_URL);
      if (match) finish(undefined, match[0].replace(/\/$/, ""));
    };

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => {
      finish(error);
    });
    child.on("exit", (code) => {
      child = null;
      finish(new Error(`cloudflared encerrou (código ${code ?? "?"}).`));
    });

    const timer = setTimeout(() => {
      finish(new Error("Timeout ao criar o túnel HTTPS. Verifique a internet e tente de novo."));
    }, 90_000);
  });
}

export function stopCloudflareTunnel(): void {
  if (!child) return;
  const current = child;
  child = null;
  killProcessTree(current);
}
