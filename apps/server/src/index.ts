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
  viewerDist,
  viewerPort,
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

let heartbeat: ReturnType<typeof setInterval> | null = null;
let publicBaseUrl = PUBLIC_URL;
let started = false;
let viewerMounted = false;
let stopping = false;

function joinInfoFor(code: string) {
  const scheme = tls ? "https" : "http";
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

function mountViewer(): void {
  if (viewerMounted) return;
  viewerMounted = true;
  const dist = viewerDist();
  if (fs.existsSync(path.join(dist, "index.html"))) {
    app.use(express.static(dist));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/ws") || req.path.startsWith("/health")) {
        next();
        return;
      }
      res.sendFile(path.join(dist, "index.html"));
    });
    return;
  }

  const forward = proxyViewer(viewerPort());
  app.use((req, res, next) => {
    if (req.path.startsWith("/ws") || req.path.startsWith("/health")) {
      next();
      return;
    }
    forward(req, res);
  });
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "streamae-signaling" });
});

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

function startHeartbeat(): void {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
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
}

export async function startServer(): Promise<void> {
  if (started) return;
  started = true;
  stopping = false;
  publicBaseUrl = PUBLIC_URL;
  mountViewer();
  startHeartbeat();

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      started = false;
      reject(error);
    };
    server.once("error", onError);
    server.listen(PORT, "0.0.0.0", () => {
      server.off("error", onError);
      const scheme = tls ? "https" : "http";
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

      if (!tunnelEnabled()) {
        resolve();
        return;
      }

      void startCloudflareTunnel(PORT)
        .then((url) => {
          publicBaseUrl = url;
          console.log(`  Público: ${url}`);
          rooms.broadcast({ type: "tunnel-ready", url });
        })
        .catch((error) => {
          console.error(`Túnel HTTPS falhou: ${error instanceof Error ? error.message : error}`);
        });

      resolve();
    });
  });
}

export async function stopServer(): Promise<void> {
  if (stopping) return;
  stopping = true;
  started = false;
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
  rooms.shutdown("O host encerrou.");
  stopCloudflareTunnel();

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(finish, 2500);
    const closeHttp = () => {
      if (!server.listening) {
        clearTimeout(timer);
        finish();
        return;
      }
      server.close(() => {
        clearTimeout(timer);
        finish();
      });
    };
    try {
      wss.close(() => closeHttp());
    } catch {
      closeHttp();
    }
  });
}

const runningInsideElectron =
  Boolean(process.versions.electron) && process.env.ELECTRON_RUN_AS_NODE !== "1";

if (!runningInsideElectron) {
  void startServer().catch((error) => {
    console.error(error);
    process.exit(1);
  });
  process.on("exit", () => {
    stopCloudflareTunnel();
  });
  process.on("SIGINT", () => {
    void stopServer().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void stopServer().finally(() => process.exit(0));
  });
}
