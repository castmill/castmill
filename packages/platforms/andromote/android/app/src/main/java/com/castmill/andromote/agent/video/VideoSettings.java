package com.castmill.andromote.agent.video;

import org.json.JSONObject;

/** Requested stream parameters (session defaults, updated by CONTROL "video"). */
public final class VideoSettings {
  public final String codec;
  public final int maxSize;
  public final int bitrate;
  public final int fps;
  /** Pick maxSize/fps/bitrate automatically ({@link AutoQuality}); the explicit values are unused. */
  public final boolean auto;

  public VideoSettings(String codec, int maxSize, int bitrate, int fps) {
    this(codec, maxSize, bitrate, fps, false);
  }

  public VideoSettings(String codec, int maxSize, int bitrate, int fps, boolean auto) {
    this.auto = auto;
    this.codec = "jpeg".equals(codec) ? "jpeg" : "h264";
    this.maxSize = clamp(maxSize, 160, 4096);
    this.bitrate = clamp(bitrate, 100_000, 20_000_000);
    this.fps = clamp(fps, 1, 60);
  }

  public static VideoSettings defaults() {
    return new VideoSettings("h264", 1280, 2_000_000, 24);
  }

  /** Applies any subset of {codec,max_size,bitrate,fps,auto}. */
  public VideoSettings merge(JSONObject msg) {
    return new VideoSettings(
        msg.has("codec") ? msg.optString("codec", codec) : codec,
        msg.has("max_size") ? msg.optInt("max_size", maxSize) : maxSize,
        msg.has("bitrate") ? msg.optInt("bitrate", bitrate) : bitrate,
        msg.has("fps") ? msg.optInt("fps", fps) : fps,
        msg.has("auto") ? msg.optBoolean("auto", auto) : auto);
  }

  /** These settings with the parameters of an automatic quality level. */
  public VideoSettings withLevel(AutoQuality.Level level) {
    return new VideoSettings(codec, level.maxSize, level.bitrate, level.fps, true);
  }

  /** True if switching from this to {@code other} needs an encoder restart. */
  public boolean needsRestart(VideoSettings other) {
    return !codec.equals(other.codec) || maxSize != other.maxSize || fps != other.fps;
  }

  private static int clamp(int v, int min, int max) {
    return Math.max(min, Math.min(max, v));
  }
}
