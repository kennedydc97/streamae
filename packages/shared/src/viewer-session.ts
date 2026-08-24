import type { IceServer, ServerMessage, SignalData } from "./protocol.ts";
import { SignalingClient } from "./signaling.ts";
import { closePeerConnection, createPeerConnection } from "./webrtc.ts";

export type ViewerStatus = "connecting" | "connected" | "reconnecting" | "ended" | "error";

export type ViewerSessionHandlers = {
  onStatus?: (status: ViewerStatus, detail?: string) => void;
  onStream?: (stream: MediaStream) => void;
  onError?: (message: string) => void;
};

export class ViewerSession {
  private signaling = new SignalingClient();
  private iceServers: IceServer[] = [];
  private hostId: string | null = null;
  private pc: RTCPeerConnection | null = null;
  private pendingSignals: Array<{ from: string; data: SignalData }> = [];
  private handlers: ViewerSessionHandlers = {};
  private closed = false;
  private signalingUrl = "";
  private room = "";
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;

  async join(
    signalingUrl: string,
    room: string,
    handlers: ViewerSessionHandlers = {},
  ): Promise<void> {
    this.handlers = handlers;
    this.signalingUrl = signalingUrl;
    this.room = room;
    this.closed = false;
    this.reconnectAttempts = 0;
    this.handlers.onStatus?.("connecting");
    await this.openAndJoin();
  }

  async leave(): Promise<void> {
    this.closed = true;
    this.clearReconnect();
    try {
      if (this.signaling.connected) {
        this.signaling.send({ type: "hang-up" });
      }
    } catch {
      // ignore
    }
    this.cleanup();
  }

  private async openAndJoin(): Promise<void> {
    await this.signaling.connect(this.signalingUrl, {
      onMessage: (message) => {
        void this.handle(message);
      },
      onClose: () => {
        if (this.closed) return;
        this.scheduleReconnect();
      },
    });
    this.signaling.send({ type: "join-room", room: this.room });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    if (this.reconnectAttempts > 20) {
      this.handlers.onStatus?.("ended", "Conexão encerrada.");
      return;
    }
    this.handlers.onStatus?.("reconnecting", "Reconectando…");
    const delay = Math.min(1000 * 2 ** (this.reconnectAttempts - 1), 8000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, delay);
  }

  private async reconnect(): Promise<void> {
    if (this.closed) return;
    closePeerConnection(this.pc);
    this.pc = null;
    this.hostId = null;
    this.pendingSignals = [];
    try {
      await this.openAndJoin();
    } catch {
      this.scheduleReconnect();
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private cleanup(): void {
    this.clearReconnect();
    closePeerConnection(this.pc);
    this.pc = null;
    this.signaling.close();
  }

  private ensurePeer(): RTCPeerConnection {
    if (this.pc) return this.pc;

    const pc = createPeerConnection(this.iceServers);
    this.pc = pc;

    const remote = new MediaStream();
    pc.ontrack = (event) => {
      const incoming = event.streams[0];
      if (incoming) {
        this.handlers.onStream?.(incoming);
      } else {
        if (!remote.getTracks().includes(event.track)) {
          remote.addTrack(event.track);
        }
        this.handlers.onStream?.(remote);
      }
      this.handlers.onStatus?.("connected");
    };

    pc.onicecandidate = (event) => {
      if (!event.candidate || !this.hostId) return;
      this.signaling.send({
        type: "signal",
        to: this.hostId,
        data: {
          kind: "ice",
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      });
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        this.handlers.onStatus?.("connected");
      } else if (pc.connectionState === "connecting" || pc.connectionState === "new") {
        this.handlers.onStatus?.("connecting");
      } else if (pc.connectionState === "disconnected") {
        this.handlers.onStatus?.("reconnecting");
      } else if (pc.connectionState === "failed") {
        this.handlers.onStatus?.("error", "Falha na conexão WebRTC.");
      }
    };

    return pc;
  }

  private async handle(message: ServerMessage): Promise<void> {
    switch (message.type) {
      case "welcome":
        this.iceServers = message.iceServers;
        break;
      case "joined":
        this.hostId = message.hostId;
        this.reconnectAttempts = 0;
        this.ensurePeer();
        await this.flushSignals();
        break;
      case "signal":
        this.pendingSignals.push({ from: message.from, data: message.data });
        await this.flushSignals();
        break;
      case "room-closed":
        this.closed = true;
        this.cleanup();
        this.handlers.onStatus?.("ended", message.reason);
        break;
      case "error":
        this.handlers.onError?.(message.message);
        this.handlers.onStatus?.("error", message.message);
        break;
      default:
        break;
    }
  }

  private async flushSignals(): Promise<void> {
    if (!this.hostId) return;
    const pc = this.ensurePeer();
    const queued = this.pendingSignals;
    this.pendingSignals = [];

    for (const item of queued) {
      if (item.from !== this.hostId) continue;
      await this.applySignal(pc, item.data);
    }
  }

  private async applySignal(pc: RTCPeerConnection, data: SignalData): Promise<void> {
    if (data.kind === "offer") {
      await pc.setRemoteDescription({ type: "offer", sdp: data.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (this.hostId) {
        this.signaling.send({
          type: "signal",
          to: this.hostId,
          data: { kind: "answer", sdp: answer.sdp ?? "" },
        });
      }
      return;
    }

    if (data.kind === "ice" && data.candidate) {
      try {
        await pc.addIceCandidate({
          candidate: data.candidate,
          sdpMid: data.sdpMid,
          sdpMLineIndex: data.sdpMLineIndex,
        });
      } catch {
        // ignore
      }
    }
  }
}
