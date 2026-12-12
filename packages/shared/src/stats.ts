export type QualityLimit = "none" | "bandwidth" | "cpu" | "other";

export type ViewerSendStats = {
  peerId: string;
  codec: string;
  encoder: string;
  width: number;
  height: number;
  fps: number;
  /** Bitrate de vídeo medido desde a amostra anterior; null na primeira leitura. */
  bitrate: number | null;
  /** Bitrate que o WebRTC pediu ao encoder (já limitado pelo teto e pela rede). */
  targetBitrate: number | null;
  /** Estimativa de banda de saída do WebRTC até este espectador. */
  availableBitrate: number | null;
  /**
   * Motivo que o encoder reporta para estar reduzindo a qualidade agora.
   * "bandwidth" = bitrate liberado insuficiente, seja pela rede ou pelo teto.
   */
  limit: QualityLimit;
  /** Fração (0–1) do tempo de envio em que faltou bitrate / CPU. */
  limitedByBandwidth: number;
  limitedByCpu: number;
  rttMs: number | null;
  lossPercent: number | null;
  /** true quando a mídia passa por um servidor TURN em vez de ir direto. */
  relayed: boolean;
};

export type SendSample = { bytes: number; timestamp: number };

type Stat = { id: string; type: string; timestamp: number; [key: string]: unknown };

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function limitOf(value: unknown): QualityLimit {
  return value === "bandwidth" || value === "cpu" || value === "other" ? value : "none";
}

export async function readSendStats(
  peerId: string,
  pc: RTCPeerConnection,
  previous?: SendSample,
): Promise<{ stats: ViewerSendStats; sample: SendSample } | null> {
  const report = await pc.getStats();
  const all: Stat[] = [];
  report.forEach((entry: Stat) => all.push(entry));
  const byId = new Map(all.map((entry) => [entry.id, entry]));
  const get = (id: unknown) => (typeof id === "string" ? byId.get(id) : undefined);

  const outbound = all.find((entry) => entry.type === "outbound-rtp" && entry.kind === "video");
  if (!outbound) return null;

  const remote =
    get(outbound.remoteId) ??
    all.find((entry) => entry.type === "remote-inbound-rtp" && entry.kind === "video");
  const transport = all.find((entry) => entry.type === "transport");
  const pair =
    get(transport?.selectedCandidatePairId) ??
    all.find((entry) => entry.type === "candidate-pair" && entry.nominated === true && entry.state === "succeeded");

  const bytes = num(outbound.bytesSent) ?? 0;
  const sample = { bytes, timestamp: outbound.timestamp };
  const elapsed = previous ? (sample.timestamp - previous.timestamp) / 1000 : 0;
  const bitrate =
    previous && elapsed > 0 && bytes >= previous.bytes ? ((bytes - previous.bytes) * 8) / elapsed : null;

  const durations = (outbound.qualityLimitationDurations ?? {}) as Record<string, unknown>;
  const total = Object.values(durations).reduce<number>((sum, value) => sum + (num(value) ?? 0), 0);
  const share = (key: string) => (total > 0 ? (num(durations[key]) ?? 0) / total : 0);

  const rtt = num(remote?.roundTripTime) ?? num(pair?.currentRoundTripTime);
  const lost = num(remote?.fractionLost);

  return {
    sample,
    stats: {
      peerId,
      codec: str(get(outbound.codecId)?.mimeType).replace(/^video\//i, ""),
      encoder: str(outbound.encoderImplementation),
      width: num(outbound.frameWidth) ?? 0,
      height: num(outbound.frameHeight) ?? 0,
      fps: num(outbound.framesPerSecond) ?? 0,
      bitrate,
      targetBitrate: num(outbound.targetBitrate),
      availableBitrate: num(pair?.availableOutgoingBitrate),
      limit: limitOf(outbound.qualityLimitationReason),
      limitedByBandwidth: share("bandwidth"),
      limitedByCpu: share("cpu"),
      rttMs: rtt == null ? null : rtt * 1000,
      lossPercent: lost == null ? null : lost * 100,
      relayed:
        get(pair?.localCandidateId)?.candidateType === "relay" ||
        get(pair?.remoteCandidateId)?.candidateType === "relay",
    },
  };
}
