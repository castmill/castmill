package com.castmill.andromote.agent.video;

import java.util.Locale;

/** Pure helpers for video sizing and H.264 parameter sets. */
public final class VideoUtil {
  private VideoUtil() {}

  /**
   * Fits {@code width x height} into {@code maxSize} (longest side), keeping the aspect ratio, and
   * rounds both sides down to a multiple of 16 (minimum 16). {@code maxSize <= 0} means no limit.
   */
  public static int[] fitSize(int width, int height, int maxSize) {
    int longest = Math.max(width, height);
    if (maxSize <= 0 || maxSize > longest) maxSize = longest;
    double scale = longest > 0 ? (double) maxSize / longest : 1.0;
    int w = round16(width * scale, maxSize);
    int h = round16(height * scale, maxSize);
    return new int[] {w, h};
  }

  private static int round16(double value, int max) {
    int v = (int) Math.round(value / 16.0) * 16;
    while (v > max && v > 16) v -= 16;
    return Math.max(16, v);
  }

  /** Returns the offset of the first SPS NAL unit header (type 7) in Annex B data, or -1. */
  public static int findSps(byte[] data, int offset, int length) {
    int end = offset + length;
    for (int i = offset; i + 3 < end; i++) {
      if (data[i] == 0 && data[i + 1] == 0) {
        int nal;
        if (data[i + 2] == 1) nal = i + 3;
        else if (data[i + 2] == 0 && i + 4 < end && data[i + 3] == 1) nal = i + 4;
        else continue;
        if (nal < end && (data[nal] & 0x1f) == 7) return nal;
      }
    }
    return -1;
  }

  /** WebCodecs codec string {@code avc1.PPCCLL} from the SPS in {@code config}, or null. */
  public static String codecString(byte[] config, int offset, int length) {
    int nal = findSps(config, offset, length);
    if (nal < 0 || nal + 3 >= offset + length) return null;
    return String.format(
        Locale.US,
        "avc1.%02X%02X%02X",
        config[nal + 1] & 0xff,
        config[nal + 2] & 0xff,
        config[nal + 3] & 0xff);
  }

  /** True if Annex B {@code data} contains an IDR slice (NAL type 5). */
  public static boolean containsIdr(byte[] data, int offset, int length) {
    int end = offset + length;
    for (int i = offset; i + 3 < end; i++) {
      if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 && (data[i + 3] & 0x1f) == 5) {
        return true;
      }
    }
    return false;
  }
}
