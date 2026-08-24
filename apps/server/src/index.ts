import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import express from "express";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientMessage } from "@streamae/shared/protocol";
import {
  iceServers,
  lanInterfaces,
  listInterfaces,
  PORT,
  PUBLIC_URL,
  tlsOptions,
  VIEWER_BUILT,
  VIEWER_DIST,
  VIEWER_PORT,
} from "./config.ts";
import { proxyViewer } from "./proxy-viewer.ts";
import { RoomManager } from "./rooms.ts";
import { HOST_TOKEN, isLocalUnproxied } from "./host-auth.ts";
import { startCloudflareTunnel, stopCloudflareTunnel, tunnelEnabled } from "./tunnel.ts";

const app = express();
const tls = tlsOptions();
const server = tls ? https.createServer(tls, app) : http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
const rooms = new RoomManager();
const PING_MS = 25_000;

type AliveSocket = WebSocket & { isAlive?: boolean };

const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    const socket = client as AliveSocket;
    if (socket.isAlive === false) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, PING_MS);
heartbeat.unref();
const scheme = tls ? "https" : "http";
let publicBaseUrl = PUBLIC_URL;

function joinInfoFor(code: string) {
  const networks = lanInterfaces().map((item) => ({
    name: item.name,
    ip: item.ip,
    url: `${scheme}://${item.ip}:${PORT}/room/${code}`,
  }));
  const localUrl = `${scheme}://127.0.0.1:${PORT}/room/${code}`;
  const publicRoom = publicBaseUrl ? `${publicBaseUrl}/room/${code}` : "";
  const urls = [
    ...(publicRoom ? [publicRoom] : []),
    ...networks.map((item) => item.url),
    localUrl,
    `${scheme}://localhost:${PORT}/room/${code}`,
  ];
  return {
    joinUrl: publicRoom || networks[0]?.url || localUrl,
    joinUrls: urls,
    networks,
  };
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "streamae-signaling" });
});

if (fs.existsSync(VIEWER_DIST)) {
  app.use(express.static(VIEWER_DIST));
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/ws") || req.path.startsWith("/health")) {
      next();
      return;
    }
    res.sendFile(path.join(VIEWER_DIST, "index.html"));
  });
} else {
  const forward = proxyViewer(VIEWER_PORT);
  app.use((req, res, next) => {
    if (req.path.startsWith("/ws") || req.path.startsWith("/health")) {
      next();
      return;
    }
    forward(req, res);
  });
}

wss.on("connection", (ws: AliveSocket, req) => {
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });
  const peer = rooms.addPeer(ws, isLocalUnproxied(req));
  rooms.send(peer, {
    type: "welcome",
    peerId: peer.id,
    iceServers: iceServers(),
    publicUrl: publicBaseUrl || undefined,
  });

  ws.on("message", (raw) => {
    const text = typeof raw === "string" ? raw : raw.toString();
    if (text.length > 64_000) {
      rooms.send(peer, { type: "error", message: "Mensagem grande demais." });
      return;
    }

    let message: ClientMessage;
    try {
      message = JSON.parse(text) as ClientMessage;
    } catch {
      rooms.send(peer, { type: "error", message: "JSON inválido." });
      return;
    }

    switch (message.type) {
      case "create-room":
        rooms.createRoom(peer, joinInfoFor, message.token);
        break;
      case "join-room":
        rooms.joinRoom(peer, message.room);
        break;
      case "signal":
        rooms.signal(peer, message.to, message.data);
        break;
      case "hang-up":
        rooms.leave(peer);
        break;
      case "ping":
        ws.isAlive = true;
        rooms.send(peer, { type: "pong" });
        break;
      default:
        rooms.send(peer, { type: "error", message: "Tipo de mensagem desconhecido." });
    }
  });

  ws.on("close", () => {
    rooms.disconnect(ws);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  const local = `${scheme}://127.0.0.1:${PORT}`;
  console.log("Streamae signaling");
  console.log(`  Local:  ${local}`);
  for (const item of lanInterfaces()) {
    console.log(`  Rede:   ${scheme}://${item.ip}:${PORT}  (${item.name})`);
  }
  for (const item of listInterfaces().filter((entry) => entry.virtual || entry.linkLocal)) {
    console.log(`  Ignorado: ${item.ip} (${item.name})`);
  }
  console.log(`  WS:     ${local.replace(/^http/, "ws")}/ws`);
  console.log("  Criar sala: só deste PC (sem passar pelo túnel), ou com o token.");
  console.log(`  Token:  ${HOST_TOKEN}`);

  if (!tunnelEnabled()) return;

  void startCloudflareTunnel(PORT)
    .then((url) => {
      publicBaseUrl = url;
      console.log(`  Público: ${url}`);
      rooms.broadcast({ type: "tunnel-ready", url });
    })
    .catch((error) => {
      console.error(`Túnel HTTPS falhou: ${error instanceof Error ? error.message : error}`);
    });
});

process.on("exit", () => {
  clearInterval(heartbeat);
  stopCloudflareTunnel();
});
process.on("SIGINT", () => {
  stopCloudflareTunnel();
  process.exit(0);
});
process.on("SIGTERM", () => {
  stopCloudflareTunnel();
  process.exit(0);
});
