package com.castmill.andromote.agent.video;

import org.json.JSONObject;

/** Requested stream parameters (session defaults, updated by CONTROL "video"). */
public final class VideoSettings {
  public final String codec;
  public final int maxSize;
  public final int bitrate;
  public final int fps;

  public VideoSettings(String codec, int maxSize, int bitrate, int fps) {
    this.codec = "jpeg".equals(codec) ? "jpeg" : "h264";
    this.maxSize = clamp(maxSize, 160, 4096);
    this.bitrate = clamp(bitrate, 100_000, 20_000_000);
    this.fps = clamp(fps, 1, 60);
  }

  public static VideoSettings defaults() {
    return new VideoSettings("h264", 1280, 2_000_000, 24);
  }

  /** Applies any subset of {codec,max_size,bitrate,fps}. */
  public VideoSettings merge(JSONObject msg) {
    return new VideoSettings(
        msg.has("codec") ? msg.optString("codec", codec) : codec,
        msg.has("max_size") ? msg.optInt("max_size", maxSize) : maxSize,
        msg.has("bitrate") ? msg.optInt("bitrate", bitrate) : bitrate,
        msg.has("fps") ? msg.optInt("fps", fps) : fps);
  }

  /** True if switching from this to {@code other} needs an encoder restart. */
  public boolean needsRestart(VideoSettings other) {
    return !codec.equals(other.codec) || maxSize != other.maxSize || fps != other.fps;
  }

  private static int clamp(int v, int min, int max) {
    return Math.max(min, Math.min(max, v));
  }
}
