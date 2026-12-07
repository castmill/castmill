import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoRenderer, type VideoEnvironment } from './video-renderer';
import type { VideoFrame } from './protocol';

class FakeDecoder {
  static instances: FakeDecoder[] = [];
  static supported = true;
  static isConfigSupported = vi.fn(async (config: any) => ({
    supported: FakeDecoder.supported,
    config,
  }));
  state = 'unconfigured';
  decodeQueueSize = 0;
  configured: any[] = [];
  decoded: any[] = [];
  throwOnDecode = false;

  constructor(
    public init: { output: (f: any) => void; error: (e: any) => void }
  ) {
    FakeDecoder.instances.push(this);
  }
  configure(config: any) {
    this.configured.push(config);
    this.state = 'configured';
  }
  decode(chunk: any) {
    if (this.throwOnDecode) throw new Error('bad chunk');
    this.decoded.push(chunk);
  }
  close() {
    this.state = 'closed';
  }
  fail() {
    this.state = 'closed';
    this.init.error(new Error('decode error'));
  }
}

class FakeChunk {
  constructor(public init: any) {}
}

const frame = (
  key: boolean,
  data = [0, 0, 0, 1, 0x65],
  config = false
): VideoFrame => ({
  key,
  config,
  ptsUs: 1,
  data: new Uint8Array(data),
});

const jpeg = (n = 1) => new Uint8Array([0xff, 0xd8, n]);

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('VideoRenderer', () => {
  let canvas: HTMLCanvasElement;
  let ctx: { drawImage: ReturnType<typeof vi.fn> };
  let send: ReturnType<typeof vi.fn>;
  let onSize: ReturnType<typeof vi.fn>;

  const h264Env = (): VideoEnvironment => ({
    VideoDecoder: FakeDecoder,
    EncodedVideoChunk: FakeChunk,
  });

  beforeEach(() => {
    FakeDecoder.instances = [];
    FakeDecoder.supported = true;
    FakeDecoder.isConfigSupported.mockClear();
    canvas = document.createElement('canvas');
    ctx = { drawImage: vi.fn() };
    vi.spyOn(canvas, 'getContext').mockReturnValue(ctx as any);
    send = vi.fn();
    onSize = vi.fn();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('decodes H.264 with WebCodecs and draws frames', async () => {
    const renderer = new VideoRenderer(canvas, send, onSize, h264Env());
    await renderer.configure({
      codec: 'h264',
      codec_string: 'avc1.640028',
      width: 720,
      height: 1280,
    });

    expect(FakeDecoder.isConfigSupported).toHaveBeenCalledWith({
      codec: 'avc1.640028',
      optimizeForLatency: true,
    });
    expect(renderer.mode).toBe('h264');
    expect(canvas.width).toBe(720);
    expect(onSize).toHaveBeenCalledWith(720, 1280);
    expect(send).toHaveBeenCalledWith({ t: 'keyframe' });
    const decoder = FakeDecoder.instances[0];
    expect(decoder.configured).toEqual([
      { codec: 'avc1.640028', optimizeForLatency: true },
    ]);

    // Deltas before the first key frame are dropped.
    renderer.handleFrame(frame(false));
    expect(decoder.decoded).toHaveLength(0);

    // Codec config is prepended to the next key frame.
    renderer.handleFrame(frame(false, [9, 9], true));
    renderer.handleFrame(frame(true, [1]));
    renderer.handleFrame(frame(false, [2]));
    expect(decoder.decoded.map((c: any) => c.init.type)).toEqual([
      'key',
      'delta',
    ]);
    expect([...decoder.decoded[0].init.data]).toEqual([9, 9, 1]);

    const videoFrame = {
      displayWidth: 1280,
      displayHeight: 720,
      close: vi.fn(),
    };
    decoder.init.output(videoFrame);
    expect(canvas.width).toBe(1280);
    expect(ctx.drawImage).toHaveBeenCalledWith(videoFrame, 0, 0, 1280, 720);
    expect(videoFrame.close).toHaveBeenCalled();

    const stats = renderer.takeStats();
    expect(stats.fps).toBeGreaterThan(0);
    expect(stats.bitrate).toBeGreaterThan(0);
    expect(renderer.takeStats()).toEqual({ fps: 0, bitrate: 0 });
  });

  it('uses the default codec and drops deltas when the queue is full', async () => {
    const renderer = new VideoRenderer(canvas, send, undefined, h264Env());
    await renderer.configure({ codec: 'h264', width: 10, height: 10 });
    expect(FakeDecoder.isConfigSupported.mock.calls[0][0].codec).toBe(
      'avc1.42E01F'
    );
    const decoder = FakeDecoder.instances[0];
    renderer.handleFrame(frame(true));
    decoder.decodeQueueSize = 20;
    send.mockClear();
    renderer.handleFrame(frame(false));
    expect(send).toHaveBeenCalledWith({ t: 'keyframe' });
    expect(decoder.decoded).toHaveLength(1);
  });

  it('recreates the decoder after an error and falls back to JPEG on repeated errors', async () => {
    const renderer = new VideoRenderer(canvas, send, undefined, h264Env());
    await renderer.configure({ codec: 'h264', width: 10, height: 10 });
    FakeDecoder.instances[0].fail();
    expect(FakeDecoder.instances).toHaveLength(2);
    expect(renderer.mode).toBe('h264');

    // A synchronous decode exception also counts as an error.
    renderer.handleFrame(frame(true));
    FakeDecoder.instances[1].throwOnDecode = true;
    renderer.handleFrame(frame(true));
    expect(FakeDecoder.instances).toHaveLength(3);

    FakeDecoder.instances[2].fail();
    expect(renderer.mode).toBe('jpeg_requested');
    expect(send).toHaveBeenLastCalledWith({ t: 'video', codec: 'jpeg' });

    // A later H.264 config keeps asking for JPEG.
    send.mockClear();
    await renderer.configure({ codec: 'h264', width: 10, height: 10 });
    expect(send).toHaveBeenCalledWith({ t: 'video', codec: 'jpeg' });
  });

  it('requests JPEG when WebCodecs is missing and renders JPEG with createImageBitmap', async () => {
    const bitmap = { width: 300, height: 600, close: vi.fn() };
    const createImageBitmap = vi.fn().mockResolvedValue(bitmap);
    const renderer = new VideoRenderer(canvas, send, onSize, {
      createImageBitmap,
    });
    await renderer.configure({ codec: 'h264', width: 10, height: 20 });
    expect(renderer.mode).toBe('jpeg_requested');
    expect(send).toHaveBeenCalledWith({ t: 'video', codec: 'jpeg' });

    // H.264 data still in flight is ignored.
    renderer.handleFrame(frame(true));
    expect(createImageBitmap).not.toHaveBeenCalled();

    await renderer.configure({ codec: 'jpeg', width: 300, height: 600 });
    expect(renderer.mode).toBe('jpeg');
    renderer.handleFrame(frame(true, [...jpeg(1)]));
    // While decoding, only the newest pending frame is kept.
    renderer.handleFrame(frame(true, [...jpeg(2)]));
    renderer.handleFrame(frame(true, [...jpeg(3)]));
    await flush();
    expect(createImageBitmap).toHaveBeenCalledTimes(2);
    expect(ctx.drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 300, 600);
    expect(bitmap.close).toHaveBeenCalled();
  });

  it('switches to JPEG when the codec is not supported', async () => {
    FakeDecoder.supported = false;
    const renderer = new VideoRenderer(canvas, send, undefined, h264Env());
    await renderer.configure({ codec: 'h264', width: 1, height: 1 });
    expect(renderer.mode).toBe('jpeg_requested');
  });

  it('treats isConfigSupported failures as unsupported', async () => {
    const env = h264Env();
    env.VideoDecoder = Object.assign(function () {}, {
      isConfigSupported: () => Promise.reject(new Error('no')),
    });
    const renderer = new VideoRenderer(canvas, send, undefined, env);
    await renderer.configure({ codec: 'h264', width: 1, height: 1 });
    expect(renderer.mode).toBe('jpeg_requested');
  });

  it('falls back to an Image element without createImageBitmap', async () => {
    const images: any[] = [];
    const env: VideoEnvironment = {
      createObjectURL: vi.fn(() => 'blob:1'),
      revokeObjectURL: vi.fn(),
      createImage: () => {
        const image: any = { naturalWidth: 50, naturalHeight: 40 };
        images.push(image);
        return image;
      },
    };
    const renderer = new VideoRenderer(canvas, send, undefined, env);
    await renderer.configure({ codec: 'jpeg', width: 50, height: 40 });
    renderer.handleFrame(frame(true, [...jpeg()]));
    await flush();
    expect(images[0].src).toBe('blob:1');
    images[0].onload();
    await flush();
    expect(ctx.drawImage).toHaveBeenCalledWith(images[0], 0, 0, 50, 40);
    expect(env.revokeObjectURL).toHaveBeenCalledWith('blob:1');

    renderer.handleFrame(frame(true, [...jpeg()]));
    await flush();
    images[1].onerror();
    await flush();
    expect(console.warn).toHaveBeenCalled();
  });

  it('ignores frames and decoder output after dispose', async () => {
    const renderer = new VideoRenderer(canvas, send, undefined, h264Env());
    await renderer.configure({ codec: 'h264', width: 1, height: 1 });
    const decoder = FakeDecoder.instances[0];
    renderer.dispose();
    expect(decoder.state).toBe('closed');
    renderer.handleFrame(frame(true));
    expect(decoder.decoded).toHaveLength(0);
    const videoFrame = { codedWidth: 2, codedHeight: 2, close: vi.fn() };
    decoder.init.output(videoFrame);
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(videoFrame.close).toHaveBeenCalled();
    decoder.init.error(new Error('late'));
    expect(FakeDecoder.instances).toHaveLength(1);
  });

  it('discards a configure that was superseded while checking support', async () => {
    const renderer = new VideoRenderer(canvas, send, undefined, h264Env());
    const first = renderer.configure({ codec: 'h264', width: 1, height: 1 });
    await renderer.configure({ codec: 'jpeg', width: 2, height: 2 });
    await first;
    expect(renderer.mode).toBe('jpeg');
    expect(FakeDecoder.instances).toHaveLength(0);
  });
});
