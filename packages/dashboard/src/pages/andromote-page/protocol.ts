/**
 * Andromote relay WebSocket framing (see agents/systems/ANDROMOTE.md,
 * "Relay WebSocket"). Every frame is binary: one type byte and a payload.
 */

export const FrameType = {
  VideoConfig: 0x01,
  VideoFrame: 0x02,
  Control: 0x10,
  Event: 0x11,
  FileData: 0x20,
  System: 0x40,
} as const;

export const VIDEO_FLAG_KEY = 0x01;
export const VIDEO_FLAG_CONFIG = 0x02;

/** Largest FILE_DATA chunk. */
export const FILE_CHUNK_SIZE = 64 * 1024;
/** Maximum unacknowledged file data on the sending side. */
export const FILE_WINDOW_SIZE = 1024 * 1024;
/** The receiving side acknowledges every 256 KiB. */
export const FILE_ACK_INTERVAL = 256 * 1024;

export interface VideoConfig {
  codec: 'h264' | 'jpeg';
  codec_string?: string;
  width: number;
  height: number;
  rotation?: number;
  screen_width?: number;
  screen_height?: number;
  /** Level picked by automatic quality ('veryLow' | 'low' | 'medium' | 'high'). */
  auto_quality?: string;
}

export interface VideoFrame {
  key: boolean;
  config: boolean;
  ptsUs: number;
  data: Uint8Array;
}

export interface FileData {
  transferId: number;
  offset: number;
  data: Uint8Array;
}

export type NavAction =
  | 'back'
  | 'home'
  | 'recents'
  | 'power'
  | 'volume_up'
  | 'volume_down'
  | 'menu'
  | 'notifications'
  | 'wake';

export type ControlMessage = { t: string } & Record<string, unknown>;

export type EventMessage = { t: string } & Record<string, any>;

export type SystemMessage = { t: string } & Record<string, any>;

export type DecodedFrame =
  | { type: typeof FrameType.VideoConfig; config: VideoConfig }
  | { type: typeof FrameType.VideoFrame; frame: VideoFrame }
  | { type: typeof FrameType.Control; message: ControlMessage }
  | { type: typeof FrameType.Event; message: EventMessage }
  | { type: typeof FrameType.FileData; file: FileData }
  | { type: typeof FrameType.System; message: SystemMessage };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const encodeJsonFrame = (type: number, message: unknown) => {
  const payload = encoder.encode(JSON.stringify(message));
  const out = new Uint8Array(payload.length + 1);
  out[0] = type;
  out.set(payload, 1);
  return out;
};

export const encodeControl = (message: ControlMessage) =>
  encodeJsonFrame(FrameType.Control, message);

const writeU64 = (view: DataView, offset: number, value: number) => {
  view.setUint32(offset, Math.floor(value / 0x100000000));
  view.setUint32(offset + 4, value >>> 0);
};

const readU64 = (view: DataView, offset: number) =>
  view.getUint32(offset) * 0x100000000 + view.getUint32(offset + 4);

export const encodeFileData = (
  transferId: number,
  offset: number,
  data: Uint8Array
): Uint8Array => {
  const out = new Uint8Array(13 + data.length);
  const view = new DataView(out.buffer);
  out[0] = FrameType.FileData;
  view.setUint32(1, transferId >>> 0);
  writeU64(view, 5, offset);
  out.set(data, 13);
  return out;
};

export const encodeVideoFrame = (frame: VideoFrame): Uint8Array => {
  const out = new Uint8Array(10 + frame.data.length);
  const view = new DataView(out.buffer);
  out[0] = FrameType.VideoFrame;
  out[1] =
    (frame.key ? VIDEO_FLAG_KEY : 0) | (frame.config ? VIDEO_FLAG_CONFIG : 0);
  writeU64(view, 2, frame.ptsUs);
  out.set(frame.data, 10);
  return out;
};

const parseJson = (bytes: Uint8Array): any => {
  const value = JSON.parse(decoder.decode(bytes));
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid JSON payload');
  }
  return value;
};

/**
 * Decodes a relay frame. Returns null for empty, unknown or malformed frames
 * so a single bad frame never tears down the session.
 */
export const decodeFrame = (
  input: ArrayBuffer | Uint8Array
): DecodedFrame | null => {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 1) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const payload = bytes.subarray(1);

  try {
    switch (bytes[0]) {
      case FrameType.VideoConfig:
        return { type: FrameType.VideoConfig, config: parseJson(payload) };
      case FrameType.VideoFrame: {
        if (bytes.length < 10) return null;
        const flags = bytes[1];
        return {
          type: FrameType.VideoFrame,
          frame: {
            key: (flags & VIDEO_FLAG_KEY) !== 0,
            config: (flags & VIDEO_FLAG_CONFIG) !== 0,
            ptsUs: readU64(view, 2),
            data: bytes.subarray(10),
          },
        };
      }
      case FrameType.Control:
        return { type: FrameType.Control, message: parseJson(payload) };
      case FrameType.Event:
        return { type: FrameType.Event, message: parseJson(payload) };
      case FrameType.FileData:
        if (bytes.length < 13) return null;
        return {
          type: FrameType.FileData,
          file: {
            transferId: view.getUint32(1),
            offset: readU64(view, 5),
            data: bytes.subarray(13),
          },
        };
      case FrameType.System:
        return { type: FrameType.System, message: parseJson(payload) };
      default:
        return null;
    }
  } catch {
    return null;
  }
};

/** Builds the relay WebSocket URL from the API base URL. */
export const relayUrl = (baseUrl: string, relayPath: string, token: string) => {
  const base = baseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '');
  const path = relayPath.startsWith('/') ? relayPath : `/${relayPath}`;
  const separator = path.includes('?') ? '&' : '?';
  return `${base}${path}${separator}token=${encodeURIComponent(token)}`;
};
