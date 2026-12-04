package com.castmill.andromote.agent.video;

/** Receives encoded output from {@link ScreenStreamer}. */
public interface FrameSink {
  void videoConfig(String json);

  void videoFrame(int flags, long ptsUs, byte[] data, int offset, int length);

  /** True if no frame may be sent now: the link is backed up (frames are dropped). */
  boolean congested();

  /** True if frames are starting to queue up: the bitrate should be lowered. */
  boolean slow();

  void error(String code, String message);
}
