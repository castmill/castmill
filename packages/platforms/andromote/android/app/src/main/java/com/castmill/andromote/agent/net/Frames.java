package com.castmill.andromote.agent.net;

import java.nio.charset.Charset;

/** Binary relay frames: first byte is the type, the rest is the payload (see ANDROMOTE.md). */
public final class Frames {
  private Frames() {}

  public static final int VIDEO_CONFIG = 0x01;
  public static final int VIDEO_FRAME = 0x02;
  public static final int CONTROL = 0x10;
  public static final int EVENT = 0x11;
  public static final int FILE_DATA = 0x20;
  public static final int SYSTEM = 0x40;

  public static final int FLAG_KEY = 0x01;
  public static final int FLAG_CONFIG = 0x02;

  public static final int MAX_FILE_CHUNK = 64 * 1024;

  private static final Charset UTF8 = Charset.forName("UTF-8");

  public static byte[] json(int type, String json) {
    byte[] body = json.getBytes(UTF8);
    byte[] out = new byte[1 + body.length];
    out[0] = (byte) type;
    System.arraycopy(body, 0, out, 1, body.length);
    return out;
  }

  /** VIDEO_FRAME: flags u8, pts_us u64 BE, data. */
  public static byte[] videoFrame(int flags, long ptsUs, byte[] data, int offset, int length) {
    byte[] out = new byte[10 + length];
    out[0] = (byte) VIDEO_FRAME;
    out[1] = (byte) flags;
    putLong(out, 2, ptsUs);
    System.arraycopy(data, offset, out, 10, length);
    return out;
  }

  /** FILE_DATA: transfer u32 BE, offset u64 BE, chunk. */
  public static byte[] fileData(long transferId, long fileOffset, byte[] data, int offset, int length) {
    byte[] out = new byte[13 + length];
    out[0] = (byte) FILE_DATA;
    putInt(out, 1, transferId);
    putLong(out, 5, fileOffset);
    System.arraycopy(data, offset, out, 13, length);
    return out;
  }

  public static int type(byte[] frame) {
    return frame.length == 0 ? -1 : frame[0] & 0xff;
  }

  /** UTF-8 payload of a JSON frame. */
  public static String text(byte[] frame) {
    return new String(frame, 1, frame.length - 1, UTF8);
  }

  /** Parsed FILE_DATA frame (data is a view on the frame buffer). */
  public static final class FileChunk {
    public final long transferId;
    public final long offset;
    public final byte[] buffer;
    public final int dataOffset;
    public final int dataLength;

    FileChunk(long transferId, long offset, byte[] buffer, int dataOffset, int dataLength) {
      this.transferId = transferId;
      this.offset = offset;
      this.buffer = buffer;
      this.dataOffset = dataOffset;
      this.dataLength = dataLength;
    }
  }

  public static FileChunk parseFileData(byte[] frame) {
    if (frame.length < 13 || type(frame) != FILE_DATA) {
      throw new IllegalArgumentException("bad FILE_DATA frame");
    }
    return new FileChunk(getInt(frame, 1), getLong(frame, 5), frame, 13, frame.length - 13);
  }

  static void putInt(byte[] b, int at, long v) {
    b[at] = (byte) (v >>> 24);
    b[at + 1] = (byte) (v >>> 16);
    b[at + 2] = (byte) (v >>> 8);
    b[at + 3] = (byte) v;
  }

  static void putLong(byte[] b, int at, long v) {
    for (int i = 7; i >= 0; i--) {
      b[at + i] = (byte) v;
      v >>>= 8;
    }
  }

  static long getInt(byte[] b, int at) {
    return ((long) (b[at] & 0xff) << 24)
        | ((b[at + 1] & 0xff) << 16)
        | ((b[at + 2] & 0xff) << 8)
        | (b[at + 3] & 0xff);
  }

  static long getLong(byte[] b, int at) {
    long v = 0;
    for (int i = 0; i < 8; i++) v = (v << 8) | (b[at + i] & 0xff);
    return v;
  }
}
