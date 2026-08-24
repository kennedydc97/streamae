export type LoopbackMeta = {
  rate: number;
  channels: number;
  format: string;
};

export class SystemAudioBridge {
  private context: AudioContext | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private leftover: Float32Array = new Float32Array(0);
  private pending: Float32Array[] = [];
  private byteLeftover = new Uint8Array(0);
  private sourceChannels = 2;
  private preroll = 0;
  private maxQueue = 0;
  private playing = false;

  start(meta: LoopbackMeta): MediaStreamTrack {
    this.stop();
    this.sourceChannels = Math.max(1, meta.channels || 2);
    this.preroll = Math.floor(meta.rate * this.sourceChannels * 0.08);
    this.maxQueue = Math.floor(meta.rate * this.sourceChannels * 0.35);
    this.playing = false;
    this.context = new AudioContext({ sampleRate: meta.rate, latencyHint: "playback" });
    this.destination = this.context.createMediaStreamDestination();
    this.processor = this.context.createScriptProcessor(4096, 0, 2);
    this.processor.onaudioprocess = (event) => {
      this.keepAlive();
      const needed = event.outputBuffer.length;
      const interleaved = this.pull(needed * this.sourceChannels);
      const left = event.outputBuffer.getChannelData(0);
      const right = event.outputBuffer.getChannelData(1);
      for (let i = 0; i < needed; i += 1) {
        const base = i * this.sourceChannels;
        left[i] = interleaved[base] ?? 0;
        right[i] = interleaved[base + Math.min(1, this.sourceChannels - 1)] ?? left[i];
        if (this.sourceChannels > 2) {
          for (let channel = 2; channel < this.sourceChannels; channel += 1) {
            const extra = (interleaved[base + channel] ?? 0) * 0.35;
            if (channel % 2 === 0) left[i] += extra;
            else right[i] += extra;
          }
        }
      }
    };
    this.processor.connect(this.destination);
    this.keepAlive();
    const track = this.destination.stream.getAudioTracks()[0];
    track.contentHint = "music";
    return track;
  }

  push(bytes: ArrayBuffer, format: string): void {
    this.keepAlive();
    const incoming = new Uint8Array(bytes);
    const merged = new Uint8Array(this.byteLeftover.length + incoming.length);
    merged.set(this.byteLeftover);
    merged.set(incoming, this.byteLeftover.length);
    const width = format === "s16" ? 2 : 4;
    const aligned = merged.byteLength - (merged.byteLength % width);
    this.byteLeftover = merged.slice(aligned);
    if (!aligned) return;

    const view = new DataView(merged.buffer, merged.byteOffset, aligned);
    const samples =
      format === "s16"
        ? new Float32Array(aligned / 2)
        : new Float32Array(aligned / 4);
    if (format === "s16") {
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = view.getInt16(i * 2, true) / 32768;
      }
    } else {
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = view.getFloat32(i * 4, true);
      }
    }
    this.pending.push(samples);
    this.trimQueue();
  }

  stop(): void {
    this.processor?.disconnect();
    this.destination?.disconnect();
    void this.context?.close();
    this.processor = null;
    this.destination = null;
    this.context = null;
    this.pending = [];
    this.leftover = new Float32Array(0);
    this.byteLeftover = new Uint8Array(0);
    this.playing = false;
  }

  private keepAlive(): void {
    if (this.context && this.context.state !== "running") {
      void this.context.resume();
    }
  }

  private queuedSamples(): number {
    let count = this.leftover.length;
    for (const part of this.pending) count += part.length;
    return count;
  }

  private trimQueue(): void {
    while (this.queuedSamples() > this.maxQueue && this.pending.length > 1) {
      this.pending.shift();
    }
  }

  private pull(count: number): Float32Array {
    if (!this.playing) {
      if (this.queuedSamples() < this.preroll) return new Float32Array(count);
      this.playing = true;
    }

    const out = new Float32Array(count);
    let offset = 0;
    if (this.leftover.length) {
      const take = Math.min(count, this.leftover.length);
      out.set(this.leftover.subarray(0, take), 0);
      this.leftover = this.leftover.subarray(take);
      offset += take;
    }
    while (offset < count && this.pending.length) {
      const next = this.pending.shift();
      if (!next) break;
      const take = Math.min(count - offset, next.length);
      out.set(next.subarray(0, take), offset);
      offset += take;
      if (take < next.length) {
        this.leftover = new Float32Array(next.subarray(take));
      }
    }
    return out;
  }
}
