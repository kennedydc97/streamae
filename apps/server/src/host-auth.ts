import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import os from "node:os";

const PROXY_HEADERS = [
  "cf-connecting-ip",
  "cf-ray",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "cdn-loop",
  "true-client-ip",
] as const;

export const HOST_TOKEN = process.env.HOST_TOKEN?.trim() || randomBytes(24).toString("base64url");

function normalizeIp(address?: string | null): string {
  if (!address) return "";
  if (address.startsWith("::ffff:")) return address.slice(7);
  if (address === "::1") return "127.0.0.1";
  return address;
}

function localAddresses(): Set<string> {
  const ips = new Set(["127.0.0.1", "::1"]);
  for (const adapters of Object.values(os.networkInterfaces())) {
    for (const adapter of adapters ?? []) {
      if (!adapter.address) continue;
      ips.add(adapter.address);
      ips.add(normalizeIp(adapter.address));
    }
  }
  return ips;
}

function headerPresent(value: string | string[] | undefined): boolean {
  if (Array.isArray(value)) return value.some((item) => item.trim().length > 0);
  return Boolean(value?.trim());
}

export function isLocalUnproxied(req: IncomingMessage): boolean {
  for (const name of PROXY_HEADERS) {
    if (headerPresent(req.headers[name])) return false;
  }
  const ip = normalizeIp(req.socket.remoteAddress);
  const locals = localAddresses();
  return locals.has(ip) || locals.has(req.socket.remoteAddress ?? "");
}

export function hostTokenMatches(provided?: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(HOST_TOKEN);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function canCreateRoom(localUnproxied: boolean, token?: string): boolean {
  return localUnproxied || hostTokenMatches(token);
}
