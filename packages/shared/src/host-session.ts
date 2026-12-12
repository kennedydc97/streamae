import type { IceServer, JoinNetwork, ServerMessage, SignalData } from "./protocol.ts";
import { SignalingClient } from "./signaling.ts";
import { readSendStats, type SendSample, type ViewerSendStats } from "./stats.ts";
import {
  applyScreenShareParams,
  closePeerConnection,
  createPeerConnection,
  dropHardwareScreenCodecs,
  replaceTrackOfKind,
  stopStream,
  tuneAudioSender,
  tuneOpusSdp,
  tuneVideoSender,
} from "./webrtc.ts";

export type HostRoomInfo = {
  room: string;
  joinUrl: string;
  joinUrls: string[];
  networks: JoinNetwork[];
};

export type HostSessionHandlers = {
  onRoom?: (info: HostRoomInfo) => void;
  onViewerCount?: (count: number) => void;
  onError?: (message: string) => void;
  onClosed?: (reason: string) => void;
  onPublicUrl?: (url: string) => void;
};

export class HostSession {
  private signaling = new SignalingClient();
  private iceServers: IceServer[] = [];
  private stream: MediaStream | null = null;
  private peers = new Map<string, RTCPeerConnection>();
  private pendingViewers = new Set<string>();
  private sendSamples = new Map<string, SendSample>();
  private handlers: HostSessionHandlers = {};
  private closing = false;
  private cleaned = false;

  get viewerCount(): number {
    return this.peers.size + this.pendingViewers.size;
  }

  async start(
    signalingUrl: string,
    handlers: HostSessionHandlers = {},
    hostToken = "",
  ): Promise<void> {
    this.handlers = handlers;
    this.closing = false;
    this.cleaned = false;
    await this.signaling.connect(signalingUrl, {
      onMessage: (message) => {
        void this.handle(message);
      },
      onClose: () => {
        this.cleanup();
        if (this.closing) return;
        this.handlers.onClosed?.("Conexão com o servidor encerrada.");
      },
    });
    this.signaling.send(
      hostToken ? { type: "create-room", token: hostToken } : { type: "create-room" },
    );
  }

  async setStream(stream: MediaStream): Promise<void> {
    applyScreenShareParams(stream);
    const previous = this.stream;
    this.stream = stream;

    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      throw new Error("A fonte escolhida não possui vídeo.");
    }

    videoTrack.addEventListener(
      "ended",
      () => {
        this.handlers.onClosed?.("A captura da tela foi interrompida.");
      },
      { once: true },
    );

    for (const peerId of [...this.pendingViewers]) {
      this.pendingViewers.delete(peerId);
      await this.connectViewer(peerId);
    }

    for (const [peerId, pc] of this.peers) {
      await this.syncTracks(peerId, pc);
    }

    if (previous && previous !== stream) {
      stopStream(previous);
    }
  }

  /** Uma entrada por espectador que já recebe vídeo, na ordem em que entraram. */
  async getStats(): Promise<ViewerSendStats[]> {
    const result: ViewerSendStats[] = [];
    for (const [peerId, pc] of [...this.peers]) {
      try {
        const read = await readSendStats(peerId, pc, this.sendSamples.get(peerId));
        if (!read || !this.peers.has(peerId)) continue;
        this.sendSamples.set(peerId, read.sample);
        result.push(read.stats);
      } catch {
        // peer fechou durante a leitura
      }
    }
    return result;
  }

  async hangUp(): Promise<void> {
    this.closing = true;
    try {
      if (this.signaling.connected) {
        this.signaling.send({ type: "hang-up" });
      }
    } catch {
      // already disconnected
    }
    this.cleanup();
  }

  private cleanup(): void {
    if (this.cleaned) return;
    this.cleaned = true;
    for (const pc of this.peers.values()) {
      closePeerConnection(pc);
    }
    this.peers.clear();
    this.sendSamples.clear();
    this.pendingViewers.clear();
    stopStream(this.stream);
    this.stream = null;
    this.signaling.close();
    this.handlers.onViewerCount?.(0);
  }

  private async handle(message: ServerMessage): Promise<void> {
    switch (message.type) {
      case "welcome":
        this.iceServers = message.iceServers;
        if (message.publicUrl) {
          this.handlers.onPublicUrl?.(message.publicUrl);
        }
        break;
      case "tunnel-ready":
        this.handlers.onPublicUrl?.(message.url);
        break;
      case "room-created":
        this.handlers.onRoom?.({
          room: message.room,
          joinUrl: message.joinUrl,
          joinUrls: message.joinUrls,
          networks: message.networks,
        });
        break;
      case "viewer-joined":
        await this.connectViewer(message.peerId);
        break;
      case "peer-left":
        this.removeViewer(message.peerId);
        break;
      case "signal":
        await this.handleSignal(message.from, message.data);
        break;
      case "room-closed":
        this.cleanup();
        if (!this.closing) {
          this.handlers.onClosed?.(message.reason);
        }
        break;
      case "error":
        this.handlers.onError?.(message.message);
        break;
      default:
        break;
    }
  }

  private async connectViewer(peerId: string): Promise<void> {
    if (this.peers.has(peerId)) return;

    if (!this.stream) {
      this.pendingViewers.add(peerId);
      this.handlers.onViewerCount?.(this.viewerCount);
      return;
    }

    const pc = createPeerConnection(this.iceServers);
    this.peers.set(peerId, pc);
    this.handlers.onViewerCount?.(this.viewerCount);

    for (const track of this.stream.getTracks()) {
      pc.addTrack(track, this.stream);
    }

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.signaling.send({
        type: "signal",
        to: peerId,
        data: {
          kind: "ice",
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        },
      });
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") {
        void this.restartViewerIce(peerId, pc);
      } else if (pc.connectionState === "closed") {
        this.removeViewer(peerId);
      }
    };

    await this.sendOffer(peerId, pc);
  }

  private async syncTracks(peerId: string, pc: RTCPeerConnection): Promise<void> {
    if (!this.stream) return;
    let needsOffer = false;
    for (const track of this.stream.getTracks()) {
      const result = await replaceTrackOfKind(pc, track, this.stream);
      if (result === "added") needsOffer = true;
    }
    await tuneVideoSender(pc);
    await tuneAudioSender(pc);
    if (needsOffer) {
      await this.sendOffer(peerId, pc);
    }
  }

  private async restartViewerIce(peerId: string, pc: RTCPeerConnection): Promise<void> {
    if (!this.peers.has(peerId) || pc.connectionState === "closed") return;
    try {
      pc.restartIce();
      await this.sendOffer(peerId, pc, true);
    } catch {
      this.removeViewer(peerId);
    }
  }

  private async sendOffer(peerId: string, pc: RTCPeerConnection, iceRestart = false): Promise<void> {
    const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    if (offer.sdp) offer.sdp = dropHardwareScreenCodecs(tuneOpusSdp(offer.sdp));
    await pc.setLocalDescription(offer);
    await tuneVideoSender(pc);
    await tuneAudioSender(pc);
    this.signaling.send({
      type: "signal",
      to: peerId,
      data: { kind: "offer", sdp: offer.sdp ?? "" },
    });
  }

  private async handleSignal(from: string, data: SignalData): Promise<void> {
    const pc = this.peers.get(from);
    if (!pc) return;

    if (data.kind === "answer") {
      await pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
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
        // Candidate may arrive before remote description; ignore failures.
      }
    }
  }

  private removeViewer(peerId: string): void {
    const pc = this.peers.get(peerId);
    closePeerConnection(pc);
    this.peers.delete(peerId);
    this.sendSamples.delete(peerId);
    this.pendingViewers.delete(peerId);
    this.handlers.onViewerCount?.(this.viewerCount);
  }
}
