import type { IceServer } from "./protocol.ts";

export const VIDEO_MAX_BITRATE = 5_000_000;

export function createPeerConnection(iceServers: IceServer[]): RTCPeerConnection {
  return new RTCPeerConnection({
    iceServers,
    bundlePolicy: "max-bundle",
    iceCandidatePoolSize: 2,
  });
}

export function applyScreenShareParams(stream: MediaStream): void {
  for (const track of stream.getVideoTracks()) {
    track.contentHint = "detail";
  }
  for (const track of stream.getAudioTracks()) {
    track.contentHint = "music";
  }
}

export function tuneOpusSdp(sdp: string): string {
  const lines = sdp.split(/\r\n/);
  const opusPts = new Set<string>();
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
    if (match) opusPts.add(match[1]);
  }
  if (opusPts.size === 0) return sdp;

  const seen = new Set<string>();
  const next: string[] = [];
  for (const line of lines) {
    const fmtp = /^a=fmtp:(\d+)\b/i.exec(line);
    if (fmtp && opusPts.has(fmtp[1])) {
      seen.add(fmtp[1]);
      next.push(withOpusParams(line));
      continue;
    }
    next.push(line);
    const rtp = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
    if (rtp && opusPts.has(rtp[1]) && !lines.some((item) => item.startsWith(`a=fmtp:${rtp[1]} `) || item.startsWith(`a=fmtp:${rtp[1]}\t`))) {
      seen.add(rtp[1]);
      next.push(withOpusParams(`a=fmtp:${rtp[1]}`));
    }
  }
  for (const pt of opusPts) {
    if (!seen.has(pt)) next.push(withOpusParams(`a=fmtp:${pt}`));
  }
  const body = next.join("\r\n");
  return body.endsWith("\r\n") ? body : `${body}\r\n`;
}

function withOpusParams(line: string): string {
  const match = /^(a=fmtp:\d+)(?:\s+(.*))?$/i.exec(line.trim());
  if (!match) return line;
  const params = new Map<string, string>();
  if (match[2]) {
    for (const part of match[2].split(";")) {
      const [key, value] = part.split("=");
      if (key && value) params.set(key.trim(), value.trim());
    }
  }
  params.set("usedtx", "0");
  params.set("stereo", "1");
  params.set("sprop-stereo", "1");
  params.set("maxaveragebitrate", "128000");
  const body = [...params].map(([key, value]) => `${key}=${value}`).join(";");
  return `${match[1]} ${body}`;
}

export function disableAudioDtx(sdp: string): string {
  return tuneOpusSdp(sdp);
}

export function dropHardwareScreenCodecs(sdp: string): string {
  const lines = sdp.split(/\r\n/);
  const drop = new Set<string>();
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+H264\/90000/i.exec(line);
    if (match) drop.add(match[1]);
  }
  if (drop.size === 0) return sdp;

  for (const line of lines) {
    const match = /^a=fmtp:(\d+)\s+.*\bapt=(\d+)/i.exec(line);
    if (match && drop.has(match[2])) drop.add(match[1]);
  }

  const next = lines.flatMap((line) => {
    if (line.startsWith("m=video ")) {
      const parts = line.split(" ");
      return [parts.filter((part, index) => index < 3 || !drop.has(part)).join(" ")];
    }
    const match = /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)/i.exec(line);
    if (match && drop.has(match[1])) return [];
    return [line];
  });
  const body = next.join("\r\n");
  return body.endsWith("\r\n") ? body : `${body}\r\n`;
}

export async function tuneAudioSender(pc: RTCPeerConnection): Promise<void> {
  const sender = pc.getSenders().find((item) => item.track?.kind === "audio");
  if (!sender) return;

  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  params.encodings[0].maxBitrate = 128_000;
  try {
    await sender.setParameters(params);
  } catch {
    // O sender de áudio pode ainda não aceitar parâmetros.
  }
}

export async function tuneVideoSender(pc: RTCPeerConnection): Promise<void> {
  const sender = pc.getSenders().find((item) => item.track?.kind === "video");
  if (!sender) return;

  const params = sender.getParameters();
  params.degradationPreference = "maintain-resolution";
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  params.encodings[0].maxBitrate = VIDEO_MAX_BITRATE;
  params.encodings[0].maxFramerate = 30;
  try {
    await sender.setParameters(params);
  } catch {
    // Alguns browsers rejeitam setParameters antes do primeiro SDP.
  }
}

export async function replaceTrackOfKind(
  pc: RTCPeerConnection,
  track: MediaStreamTrack,
  stream: MediaStream,
): Promise<"replaced" | "added"> {
  const sender = pc.getSenders().find((item) => item.track?.kind === track.kind);
  if (sender) {
    await sender.replaceTrack(track);
    return "replaced";
  }
  pc.addTrack(track, stream);
  return "added";
}

export async function replaceVideoTrack(
  pc: RTCPeerConnection,
  track: MediaStreamTrack,
): Promise<void> {
  await replaceTrackOfKind(pc, track, new MediaStream([track]));
}

export function closePeerConnection(pc: RTCPeerConnection | null | undefined): void {
  if (!pc) return;
  pc.ontrack = null;
  pc.onicecandidate = null;
  pc.onconnectionstatechange = null;
  pc.close();
}

export function stopStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}
