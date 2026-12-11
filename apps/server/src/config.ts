import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IceServer } from "@streamae/shared/protocol";

function env(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

export const PORT = Number(env("PORT", "8787"));
export const PUBLIC_URL = env("PUBLIC_URL").replace(/\/$/, "");
export const SSL_CERT = env("SSL_CERT");
export const SSL_KEY = env("SSL_KEY");

export function viewerDist(): string {
  const fromEnv = env("VIEWER_DIST");
  if (fromEnv) return fromEnv;
  const nearby = path.resolve(process.cwd(), "../viewer/dist");
  if (fs.existsSync(path.join(nearby, "index.html"))) return nearby;
  return path.resolve(process.cwd(), "apps/viewer/dist");
}

export function viewerBuilt(): boolean {
  return fs.existsSync(path.join(viewerDist(), "index.html"));
}

export function viewerPort(): number {
  return Number(env("VIEWER_PORT", viewerBuilt() ? String(PORT) : "5173"));
}

export function iceServers(): IceServer[] {
  const stun = env(
    "STUN_URLS",
    "stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478",
  )
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean)
    .map((urls) => ({ urls }));

  const turnUrl = env("TURN_URL");
  if (!turnUrl) return stun;

  return [
    ...stun,
    {
      urls: turnUrl,
      username: env("TURN_USERNAME") || undefined,
      credential: env("TURN_CREDENTIAL") || undefined,
    },
  ];
}

function addressRank(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return 2;
  return 3;
}

function isVirtualAdapter(name: string): boolean {
  return /vEthernet|WSL|Hyper-V|VirtualBox|VMware|Docker|Loopback|Bluetooth|Default Switch/i.test(
    name,
  );
}

export type LanInterface = {
  name: string;
  ip: string;
  virtual: boolean;
  linkLocal: boolean;
};

export function listInterfaces(): LanInterface[] {
  const result: LanInterface[] = [];
  for (const [name, adapters] of Object.entries(os.networkInterfaces())) {
    for (const adapter of adapters ?? []) {
      if (adapter.internal || adapter.family !== "IPv4") continue;
      result.push({
        name,
        ip: adapter.address,
        virtual: isVirtualAdapter(name),
        linkLocal: adapter.address.startsWith("169.254."),
      });
    }
  }
  return result;
}

export function lanInterfaces(): LanInterface[] {
  return listInterfaces()
    .filter((item) => !item.virtual && !item.linkLocal)
    .sort((a, b) => {
      const wifi = (name: string) => (/wi-?fi|wlan/i.test(name) ? 0 : 1);
      return wifi(a.name) - wifi(b.name) || addressRank(a.ip) - addressRank(b.ip);
    });
}

export function lanAddresses(): string[] {
  return lanInterfaces().map((item) => item.ip);
}

export function tlsOptions(): { cert: Buffer; key: Buffer } | null {
  if (!SSL_CERT || !SSL_KEY) return null;
  return {
    cert: fs.readFileSync(SSL_CERT),
    key: fs.readFileSync(SSL_KEY),
  };
}
