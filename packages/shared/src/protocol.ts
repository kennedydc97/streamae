export type Role = "host" | "viewer";

export type JoinNetwork = {
  name: string;
  ip: string;
  url: string;
};

export type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

export type SignalData =
  | { kind: "offer"; sdp: string }
  | { kind: "answer"; sdp: string }
  | {
      kind: "ice";
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    };

export type ClientMessage =
  | { type: "create-room"; token?: string }
  | { type: "join-room"; room: string }
  | { type: "signal"; to: string; data: SignalData }
  | { type: "hang-up" }
  | { type: "ping" };

export type ServerMessage =
  | { type: "welcome"; peerId: string; iceServers: IceServer[]; publicUrl?: string }
  | { type: "tunnel-ready"; url: string }
  | {
      type: "room-created";
      room: string;
      peerId: string;
      joinUrl: string;
      joinUrls: string[];
      networks: JoinNetwork[];
    }
  | { type: "joined"; room: string; peerId: string; hostId: string }
  | { type: "viewer-joined"; peerId: string }
  | { type: "peer-left"; peerId: string }
  | { type: "signal"; from: string; data: SignalData }
  | { type: "room-closed"; reason: string }
  | { type: "error"; message: string }
  | { type: "pong" };

export const MAX_VIEWERS = 10;
export const ROOM_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
