import type { ClientMessage, ServerMessage } from "./protocol.ts";

const HEARTBEAT_MS = 20_000;

export type SignalingHandlers = {
  onMessage?: (message: ServerMessage) => void;
  onClose?: (event: CloseEvent) => void;
  onError?: (event: Event) => void;
};

export class SignalingClient {
  private ws: WebSocket | null = null;
  private handlers: SignalingHandlers = {};
  private opened: Promise<void> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private onClose: ((event: CloseEvent) => void) | null = null;

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  connect(url: string, handlers: SignalingHandlers = {}): Promise<void> {
    this.close();
    this.handlers = handlers;

    this.opened = new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;

      const onError = (event: Event) => {
        this.handlers.onError?.(event);
        reject(new Error("Não foi possível conectar ao servidor de signaling."));
      };

      ws.addEventListener(
        "open",
        () => {
          ws.removeEventListener("error", onError);
          this.startHeartbeat();
          resolve();
        },
        { once: true },
      );
      ws.addEventListener("error", onError, { once: true });
      ws.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        try {
          const message = JSON.parse(event.data) as ServerMessage;
          this.handlers.onMessage?.(message);
        } catch {
          // ignore malformed payloads
        }
      });
      this.onClose = (event) => {
        this.stopHeartbeat();
        this.handlers.onClose?.(event);
      };
      ws.addEventListener("close", this.onClose);
    });

    return this.opened;
  }

  send(message: ClientMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("Signaling desconectado.");
    }
    this.ws.send(JSON.stringify(message));
  }

  close(): void {
    this.stopHeartbeat();
    if (!this.ws) return;
    if (this.onClose) {
      this.ws.removeEventListener("close", this.onClose);
      this.onClose = null;
    }
    this.ws.close();
    this.ws = null;
    this.opened = null;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      try {
        if (this.connected) this.send({ type: "ping" });
      } catch {
        // socket already closing
      }
    }, HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}

export function defaultSignalingUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws`;
}
