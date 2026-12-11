export type LoopbackMeta = {
  rate: number;
  channels: number;
  format: string;
};

function openContext(rate: number): AudioContext {
  try {
    const context = new AudioContext({ sampleRate: rate, latencyHint: "playback" });
    if (context.sampleRate === rate) return context;
    void context.close();
  } catch {
    // The output device rejected this rate. Fall back and resample.
  }
  return new AudioContext({ latencyHint: "playback" });
}

function clampSample(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value > 1) return 1;
  if (value < -1) return -1;
  return value;
}

export class SystemAudioBridge {
  private context: AudioContext | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private leftover: Float32Array = new Float32Array(0);
  private pending: Float32Array[] = [];
  private byteLeftover = new Uint8Array(0);
  private sourceChannels = 2;
  private inputRate = 48000;
  private outputRate = 48000;
  private preroll = 0;
  private maxQueue = 0;
  private playing = false;
  private holdL = 0;
  private holdR = 0;

  async unlock(): Promise<void> {
    const ctx = new AudioContext();
    try {
      if (ctx.state === "suspended") await ctx.resume();
    } finally {
      await ctx.close();
    }
  }

  start(meta: LoopbackMeta): MediaStreamTrack {
    this.stop();
    this.sourceChannels = Math.max(1, meta.channels || 2);
    const inputRate = meta.rate || 48000;
    this.inputRate = inputRate;
    this.preroll = Math.floor(inputRate * this.sourceChannels * 0.25);
    this.maxQueue = Math.floor(inputRate * this.sourceChannels * 1);
    this.playing = false;
    this.context = openContext(inputRate);
    this.outputRate = this.context.sampleRate || inputRate;
    void this.context.resume();
    this.destination = this.context.createMediaStreamDestination();
    this.processor = this.context.createScriptProcessor(4096, 0, 2);
    this.processor.onaudioprocess = (event) => {
      this.keepAlive();
      const needed = event.outputBuffer.length;
      const left = event.outputBuffer.getChannelData(0);
      const right = event.outputBuffer.getChannelData(1);
      this.render(needed, left, right);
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
    const frame = width * this.sourceChannels;
    const aligned = merged.byteLength - (merged.byteLength % frame);
    this.byteLeftover = merged.slice(aligned);
    if (!aligned) return;

    const view = new DataView(merged.buffer, merged.byteOffset, aligned);
    const samples =
      format === "s16"
        ? new Float32Array(aligned / 2)
        : new Float32Array(aligned / 4);
    if (format === "s16") {
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = clampSample(view.getInt16(i * 2, true) / 32768);
      }
    } else {
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = clampSample(view.getFloat32(i * 4, true));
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
    this.holdL = 0;
    this.holdR = 0;
  }

  private render(frames: number, left: Float32Array, right: Float32Array): void {
    const channels = this.sourceChannels;
    const ratio = this.inputRate / this.outputRate;
    const matched = Math.abs(ratio - 1) < 0.001;
    const inputFrames = matched ? frames : Math.ceil(frames * ratio) + 2;
    const available = Math.floor(this.queuedSamples() / channels);
    const interleaved = this.pull(inputFrames * channels);
    if (!this.playing) {
      left.fill(0);
      right.fill(0);
      return;
    }

    const usable = Math.max(0, Math.min(inputFrames, available));
    if (matched) {
      for (let i = 0; i < frames; i += 1) {
        if (i < usable) {
          const mixed = this.mixFrame(interleaved, i * channels);
          left[i] = mixed.l;
          right[i] = mixed.r;
          this.holdL = mixed.l;
          this.holdR = mixed.r;
        } else {
          this.holdL *= 0.96;
          this.holdR *= 0.96;
          left[i] = this.holdL;
          right[i] = this.holdR;
        }
      }
      return;
    }

    let phase = 0;
    for (let i = 0; i < frames; i += 1) {
      const index = Math.floor(phase);
      const frac = phase - index;
      if (index + 1 >= usable) {
        this.holdL *= 0.96;
        this.holdR *= 0.96;
        left[i] = this.holdL;
        right[i] = this.holdR;
        continue;
      }
      const a = this.mixFrame(interleaved, index * channels);
      const b = this.mixFrame(interleaved, (index + 1) * channels);
      const sampleL = a.l + (b.l - a.l) * frac;
      const sampleR = a.r + (b.r - a.r) * frac;
      left[i] = sampleL;
      right[i] = sampleR;
      this.holdL = sampleL;
      this.holdR = sampleR;
      phase += ratio;
    }

    const consumed = Math.min(usable, Math.floor(phase));
    const remain = interleaved.subarray(consumed * channels, usable * channels);
    if (remain.length) this.restore(remain);
  }

  private mixFrame(interleaved: Float32Array, base: number): { l: number; r: number } {
    const channels = this.sourceChannels;
    let left = interleaved[base] ?? this.holdL;
    let right = channels > 1 ? (interleaved[base + 1] ?? left) : left;
    if (channels > 2) {
      let extraLeft = 0;
      let extraRight = 0;
      for (let channel = 2; channel < channels; channel += 1) {
        const sample = interleaved[base + channel] ?? 0;
        if (channel % 2 === 0) extraLeft += sample;
        else extraRight += sample;
      }
      left += extraLeft * 0.2;
      right += extraRight * 0.2;
    }
    return { l: clampSample(left), r: clampSample(right) };
  }

  private restore(samples: Float32Array): void {
    if (!samples.length) return;
    const copy = new Float32Array(samples);
    if (!this.leftover.length) {
      this.leftover = copy;
      return;
    }
    const merged = new Float32Array(copy.length + this.leftover.length);
    merged.set(copy);
    merged.set(this.leftover, copy.length);
    this.leftover = merged;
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
