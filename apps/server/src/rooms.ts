import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  MAX_VIEWERS,
  type JoinNetwork,
  type ServerMessage,
  type SignalData,
} from "@streamae/shared/protocol";
import { generateRoomCode, normalizeRoomCode } from "@streamae/shared/room-code";
import { canCreateRoom } from "./host-auth.ts";

export type Peer = {
  id: string;
  ws: WebSocket;
  role: "host" | "viewer" | null;
  room: string | null;
  localUnproxied: boolean;
};

export type Room = {
  code: string;
  host: Peer;
  viewers: Map<string, Peer>;
};

export class RoomManager {
  private rooms = new Map<string, Room>();
  private peers = new Map<WebSocket, Peer>();

  addPeer(ws: WebSocket, localUnproxied: boolean): Peer {
    const peer: Peer = { id: randomUUID().slice(0, 8), ws, role: null, room: null, localUnproxied };
    this.peers.set(ws, peer);
    return peer;
  }

  createRoom(
    host: Peer,
    joinInfo: (code: string) => {
      joinUrl: string;
      joinUrls: string[];
      networks: JoinNetwork[];
    },
    token?: string,
  ): Room | undefined {
    if (!canCreateRoom(host.localUnproxied, token)) {
      this.send(host, {
        type: "error",
        message: "Só o aplicativo host neste computador pode criar uma sala.",
      });
      return;
    }

    if (host.room) {
      this.leave(host, "Nova sala criada.");
    }

    let code = generateRoomCode();
    while (this.rooms.has(code)) {
      code = generateRoomCode();
    }

    host.role = "host";
    host.room = code;
    const room: Room = { code, host, viewers: new Map() };
    this.rooms.set(code, room);

    const info = joinInfo(code);
    this.send(host, {
      type: "room-created",
      room: code,
      peerId: host.id,
      joinUrl: info.joinUrl,
      joinUrls: info.joinUrls,
      networks: info.networks,
    });

    return room;
  }

  joinRoom(viewer: Peer, rawCode: string): void {
    const code = normalizeRoomCode(rawCode);
    if (!code) {
      this.send(viewer, { type: "error", message: "Código de sala inválido." });
      return;
    }

    const room = this.rooms.get(code);
    if (!room) {
      this.send(viewer, { type: "error", message: "Sala não encontrada." });
      return;
    }

    if (viewer.id === room.host.id) {
      this.send(viewer, { type: "error", message: "O host não pode entrar como espectador." });
      return;
    }

    if (room.viewers.size >= MAX_VIEWERS) {
      this.send(viewer, { type: "error", message: "A sala está lotada." });
      return;
    }

    if (viewer.room) {
      this.leave(viewer);
    }

    viewer.role = "viewer";
    viewer.room = code;
    room.viewers.set(viewer.id, viewer);

    this.send(viewer, {
      type: "joined",
      room: code,
      peerId: viewer.id,
      hostId: room.host.id,
    });
    this.send(room.host, { type: "viewer-joined", peerId: viewer.id });
  }

  signal(from: Peer, toId: string, data: SignalData): void {
    if (!from.room) {
      this.send(from, { type: "error", message: "Você não está em uma sala." });
      return;
    }

    const room = this.rooms.get(from.room);
    if (!room) {
      this.send(from, { type: "error", message: "Sala encerrada." });
      return;
    }

    const target = this.findPeerInRoom(room, toId);
    if (!target) {
      this.send(from, { type: "error", message: "Destinatário indisponível." });
      return;
    }

    const hostId = room.host.id;
    const allowed =
      (from.id === hostId && room.viewers.has(toId)) ||
      (from.role === "viewer" && toId === hostId);

    if (!allowed) {
      this.send(from, { type: "error", message: "Sinalização não permitida." });
      return;
    }

    this.send(target, { type: "signal", from: from.id, data });
  }

  leave(peer: Peer, reason = "O host encerrou a sala."): void {
    if (!peer.room) return;
    const room = this.rooms.get(peer.room);
    if (!room) {
      peer.room = null;
      peer.role = null;
      return;
    }

    if (peer.role === "host") {
      this.closeRoom(room, reason);
      return;
    }

    room.viewers.delete(peer.id);
    this.send(room.host, { type: "peer-left", peerId: peer.id });
    peer.room = null;
    peer.role = null;
  }

  disconnect(ws: WebSocket): void {
    const peer = this.peers.get(ws);
    if (!peer) return;
    this.leave(peer, "O host desconectou.");
    this.peers.delete(ws);
  }

  shutdown(reason = "O servidor foi encerrado."): void {
    for (const room of [...this.rooms.values()]) {
      this.closeRoom(room, reason);
    }
    for (const peer of [...this.peers.values()]) {
      try {
        peer.ws.close();
      } catch {
        try {
          peer.ws.terminate();
        } catch {
          // already gone
        }
      }
      this.peers.delete(peer.ws);
    }
  }

  private closeRoom(room: Room, reason: string): void {
    for (const viewer of room.viewers.values()) {
      this.send(viewer, { type: "room-closed", reason });
      viewer.room = null;
      viewer.role = null;
    }
    this.send(room.host, { type: "room-closed", reason });
    room.host.room = null;
    room.host.role = null;
    this.rooms.delete(room.code);
  }

  private findPeerInRoom(room: Room, id: string): Peer | undefined {
    if (room.host.id === id) return room.host;
    return room.viewers.get(id);
  }

  send(peer: Peer, message: ServerMessage): void {
    if (peer.ws.readyState !== peer.ws.OPEN) return;
    peer.ws.send(JSON.stringify(message));
  }

  broadcast(message: ServerMessage): void {
    for (const peer of this.peers.values()) {
      this.send(peer, message);
    }
  }
}
