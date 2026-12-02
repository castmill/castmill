import type { ControlMessage, VideoConfig, VideoFrame } from './protocol';

/** Browser APIs the renderer needs; injectable for tests. */
export interface VideoEnvironment {
  VideoDecoder?: any;
  EncodedVideoChunk?: any;
  createImageBitmap?: (blob: Blob) => Promise<ImageBitmap>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  createImage?: () => HTMLImageElement;
}

export type VideoMode = 'none' | 'h264' | 'jpeg' | 'jpeg_requested';

export interface VideoStats {
  fps: number;
  /** Received video bits per second. */
  bitrate: number;
}

const defaultEnvironment = (): VideoEnvironment => {
  const w: any = typeof window !== 'undefined' ? window : {};
  return {
    VideoDecoder: w.VideoDecoder,
    EncodedVideoChunk: w.EncodedVideoChunk,
    createImageBitmap:
      typeof w.createImageBitmap === 'function'
        ? (blob: Blob) => w.createImageBitmap(blob)
        : undefined,
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    createImage: () => new Image(),
  };
};

/** Decoder errors within this window switch to JPEG instead of retrying. */
const ERROR_WINDOW_MS = 10_000;
const MAX_DECODER_ERRORS = 3;
/** Frames waiting in the decoder before deltas are dropped. */
const MAX_DECODE_QUEUE = 8;

const isJpeg = (data: Uint8Array) =>
  data.length > 2 && data[0] === 0xff && data[1] === 0xd8;

const concat = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

/**
 * Renders the remote screen into a canvas. H.264 is decoded with WebCodecs;
 * without it (or without codec support) the device is asked for JPEG.
 */
export class VideoRenderer {
  mode: VideoMode = 'none';
  private decoder: any = null;
  private config: VideoConfig | null = null;
  private needKey = true;
  private pendingCodecConfig: Uint8Array | null = null;
  private configureGeneration = 0;
  private errorTimes: number[] = [];
  private jpegBusy = false;
  private jpegPending: Uint8Array | null = null;
  private frames = 0;
  private bytes = 0;
  private statsSince = Date.now();
  private disposed = false;
  private readonly env: VideoEnvironment;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly send: (message: ControlMessage) => void,
    private readonly onSize?: (width: number, height: number) => void,
    env?: VideoEnvironment
  ) {
    this.env = env ?? defaultEnvironment();
  }

  private resize(width: number, height: number) {
    if (width <= 0 || height <= 0) return;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.onSize?.(width, height);
  }

  private async h264Supported(codec: string): Promise<boolean> {
    const VideoDecoder = this.env.VideoDecoder;
    if (!VideoDecoder || !this.env.EncodedVideoChunk) return false;
    try {
      const result = await VideoDecoder.isConfigSupported({
        codec,
        optimizeForLatency: true,
      });
      return !!result?.supported;
    } catch {
      return false;
    }
  }

  private requestJpeg() {
    this.closeDecoder();
    this.mode = 'jpeg_requested';
    this.send({ t: 'video', codec: 'jpeg' });
  }

  /** Handles a VIDEO_CONFIG frame (first config or a resize/rotation). */
  async configure(config: VideoConfig): Promise<void> {
    const generation = ++this.configureGeneration;
    this.config = config;
    this.resize(config.width, config.height);

    if (config.codec === 'jpeg') {
      this.closeDecoder();
      this.mode = 'jpeg';
      return;
    }

    if (this.mode === 'jpeg_requested' || this.mode === 'jpeg') {
      // We already fell back; keep asking for JPEG.
      this.requestJpeg();
      return;
    }

    const codec = config.codec_string || 'avc1.42E01F';
    const supported = await this.h264Supported(codec);
    if (generation !== this.configureGeneration || this.disposed) return;
    if (!supported) {
      this.requestJpeg();
      return;
    }
    this.setupDecoder(codec);
  }

  private setupDecoder(codec: string) {
    if (!this.decoder || this.decoder.state === 'closed') {
      this.decoder = new this.env.VideoDecoder({
        output: (frame: any) => this.drawFrame(frame),
        error: (error: unknown) => this.onDecoderError(error),
      });
    }
    this.decoder.configure({ codec, optimizeForLatency: true });
    this.mode = 'h264';
    this.needKey = true;
    this.send({ t: 'keyframe' });
  }

  private onDecoderError(error: unknown) {
    console.warn('Andromote video decoder error', error);
    const now = Date.now();
    this.errorTimes = this.errorTimes
      .filter((time) => now - time < ERROR_WINDOW_MS)
      .concat(now);
    this.decoder = null;
    if (this.disposed) return;
    if (this.errorTimes.length >= MAX_DECODER_ERRORS) {
      this.requestJpeg();
      return;
    }
    const codec = this.config?.codec_string || 'avc1.42E01F';
    try {
      this.setupDecoder(codec);
    } catch {
      this.requestJpeg();
    }
  }

  private drawFrame(frame: any) {
    try {
      if (this.disposed) return;
      const width = frame.displayWidth || frame.codedWidth;
      const height = frame.displayHeight || frame.codedHeight;
      if (width && height) this.resize(width, height);
      const ctx = this.canvas.getContext('2d');
      ctx?.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      this.frames += 1;
    } finally {
      frame.close();
    }
  }

  /** Handles a VIDEO_FRAME. */
  handleFrame(frame: VideoFrame) {
    if (this.disposed) return;
    this.bytes += frame.data.length;
    if (this.mode === 'h264') {
      this.decodeH264(frame);
    } else if (
      (this.mode === 'jpeg' || this.mode === 'jpeg_requested') &&
      isJpeg(frame.data)
    ) {
      this.mode = 'jpeg';
      this.queueJpeg(frame.data);
    }
  }

  private decodeH264(frame: VideoFrame) {
    const decoder = this.decoder;
    if (!decoder || decoder.state !== 'configured') return;
    let data = frame.data;
    if (frame.config && !frame.key) {
      this.pendingCodecConfig = data;
      return;
    }
    if (this.needKey && !frame.key) return;
    if (!frame.key && decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
      this.needKey = true;
      this.send({ t: 'keyframe' });
      return;
    }
    if (frame.key && this.pendingCodecConfig) {
      data = concat(this.pendingCodecConfig, data);
      this.pendingCodecConfig = null;
    }
    this.needKey = false;
    try {
      decoder.decode(
        new this.env.EncodedVideoChunk({
          type: frame.key ? 'key' : 'delta',
          timestamp: frame.ptsUs,
          data,
        })
      );
    } catch (error) {
      try {
        decoder.close();
      } catch {
        // Already closed.
      }
      this.onDecoderError(error);
    }
  }

  private queueJpeg(data: Uint8Array) {
    if (this.jpegBusy) {
      // Only the newest picture matters.
      this.jpegPending = data;
      return;
    }
    this.jpegBusy = true;
    void this.renderJpeg(data).finally(() => {
      this.jpegBusy = false;
      const next = this.jpegPending;
      this.jpegPending = null;
      if (next && !this.disposed) this.queueJpeg(next);
    });
  }

  private async renderJpeg(data: Uint8Array) {
    const blob = new Blob([data as BlobPart], { type: 'image/jpeg' });
    try {
      if (this.env.createImageBitmap) {
        const bitmap = await this.env.createImageBitmap(blob);
        this.drawImage(bitmap, bitmap.width, bitmap.height);
        bitmap.close?.();
      } else {
        await this.renderJpegWithImage(blob);
      }
    } catch (error) {
      console.warn('Andromote JPEG frame failed', error);
    }
  }

  private renderJpegWithImage(blob: Blob) {
    return new Promise<void>((resolve, reject) => {
      const url = this.env.createObjectURL!(blob);
      const image = this.env.createImage!();
      image.onload = () => {
        this.drawImage(image, image.naturalWidth, image.naturalHeight);
        this.env.revokeObjectURL?.(url);
        resolve();
      };
      image.onerror = () => {
        this.env.revokeObjectURL?.(url);
        reject(new Error('JPEG decode failed'));
      };
      image.src = url;
    });
  }

  private drawImage(source: CanvasImageSource, width: number, height: number) {
    if (this.disposed) return;
    if (width && height) this.resize(width, height);
    const ctx = this.canvas.getContext('2d');
    ctx?.drawImage(source, 0, 0, this.canvas.width, this.canvas.height);
    this.frames += 1;
  }

  /** Frame rate and bitrate since the previous call. */
  takeStats(): VideoStats {
    const now = Date.now();
    const seconds = Math.max(0.001, (now - this.statsSince) / 1000);
    const stats = {
      fps: Math.round(this.frames / seconds),
      bitrate: Math.round((this.bytes * 8) / seconds),
    };
    this.frames = 0;
    this.bytes = 0;
    this.statsSince = now;
    return stats;
  }

  private closeDecoder() {
    const decoder = this.decoder;
    this.decoder = null;
    if (decoder && decoder.state !== 'closed') {
      try {
        decoder.close();
      } catch {
        // Already closed.
      }
    }
  }

  dispose() {
    this.disposed = true;
    this.closeDecoder();
    this.jpegPending = null;
  }
}
