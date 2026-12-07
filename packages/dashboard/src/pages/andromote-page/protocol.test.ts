import { describe, expect, it } from 'vitest';
import {
  FrameType,
  decodeFrame,
  encodeControl,
  encodeFileData,
  encodeJsonFrame,
  encodeVideoFrame,
  relayUrl,
} from './protocol';

const bytes = (...values: number[]) => new Uint8Array(values);

describe('andromote protocol', () => {
  it('round-trips CONTROL, EVENT and SYSTEM JSON frames', () => {
    const control = encodeControl({ t: 'key', code: 66, action: 'down' });
    expect(control[0]).toBe(0x10);
    expect(decodeFrame(control)).toEqual({
      type: FrameType.Control,
      message: { t: 'key', code: 66, action: 'down' },
    });

    const event = encodeJsonFrame(FrameType.Event, {
      t: 'clipboard',
      text: 'å',
    });
    expect(decodeFrame(event.buffer)).toEqual({
      type: FrameType.Event,
      message: { t: 'clipboard', text: 'å' },
    });

    const system = encodeJsonFrame(FrameType.System, { t: 'ended' });
    expect(decodeFrame(system)?.type).toBe(0x40);
  });

  it('decodes VIDEO_CONFIG', () => {
    const frame = encodeJsonFrame(FrameType.VideoConfig, {
      codec: 'h264',
      width: 720,
      height: 1280,
    });
    expect(decodeFrame(frame)).toEqual({
      type: 0x01,
      config: { codec: 'h264', width: 720, height: 1280 },
    });
  });

  it('encodes VIDEO_FRAME flags and big-endian u64 pts', () => {
    const pts = 2 ** 40 + 5;
    const encoded = encodeVideoFrame({
      key: true,
      config: true,
      ptsUs: pts,
      data: bytes(9, 8),
    });
    expect(encoded[0]).toBe(0x02);
    expect(encoded[1]).toBe(0x03);
    expect([...encoded.subarray(2, 10)]).toEqual([0, 0, 1, 0, 0, 0, 0, 5]);
    expect(decodeFrame(encoded)).toEqual({
      type: 0x02,
      frame: { key: true, config: true, ptsUs: pts, data: bytes(9, 8) },
    });

    const delta = decodeFrame(
      encodeVideoFrame({ key: false, config: false, ptsUs: 1, data: bytes() })
    );
    expect(delta).toMatchObject({ frame: { key: false, config: false } });
  });

  it('encodes FILE_DATA transfer id and offset', () => {
    const encoded = encodeFileData(0xfffffffe, 2 ** 33 + 1, bytes(1, 2, 3));
    expect(encoded[0]).toBe(0x20);
    expect([...encoded.subarray(1, 5)]).toEqual([0xff, 0xff, 0xff, 0xfe]);
    expect([...encoded.subarray(5, 13)]).toEqual([0, 0, 0, 2, 0, 0, 0, 1]);
    expect(decodeFrame(encoded)).toEqual({
      type: 0x20,
      file: {
        transferId: 0xfffffffe,
        offset: 2 ** 33 + 1,
        data: bytes(1, 2, 3),
      },
    });
  });

  it('decodes frames from a subarray with a byte offset', () => {
    const inner = encodeFileData(7, 10, bytes(4));
    const padded = new Uint8Array(inner.length + 3);
    padded.set(inner, 3);
    expect(decodeFrame(padded.subarray(3))).toMatchObject({
      file: { transferId: 7, offset: 10 },
    });
  });

  it('returns null for empty, short, unknown and malformed frames', () => {
    expect(decodeFrame(bytes())).toBeNull();
    expect(decodeFrame(bytes(0x02, 0, 0))).toBeNull();
    expect(decodeFrame(bytes(0x20, 0, 0, 0, 1))).toBeNull();
    expect(decodeFrame(bytes(0x99, 1))).toBeNull();
    expect(decodeFrame(bytes(0x10, 0x7b))).toBeNull();
    expect(decodeFrame(encodeJsonFrame(FrameType.Event, 5))).toBeNull();
    expect(decodeFrame(encodeJsonFrame(FrameType.Event, null))).toBeNull();
  });

  it('builds the relay URL', () => {
    expect(relayUrl('https://api.example.com/', '/ws/relay', 'a b')).toBe(
      'wss://api.example.com/ws/relay?token=a%20b'
    );
    expect(relayUrl('http://localhost:4000', 'relay?x=1', 't')).toBe(
      'ws://localhost:4000/relay?x=1&token=t'
    );
  });
});
