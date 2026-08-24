import type { IceServer } from "./protocol.ts";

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

export function disableAudioDtx(sdp: string): string {
  return sdp.replace(/(a=fmtp:\d+ [^\r\n]*opus[^\r\n]*)/gi, (line) =>
    /usedtx=/.test(line) ? line.replace(/usedtx=\d+/g, "usedtx=0") : `${line};usedtx=0`,
  );
}

export async function tuneVideoSender(pc: RTCPeerConnection): Promise<void> {
  const sender = pc.getSenders().find((item) => item.track?.kind === "video");
  if (!sender) return;

  const params = sender.getParameters();
  params.degradationPreference = "maintain-resolution";
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  params.encodings[0].maxBitrate = 5_000_000;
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
