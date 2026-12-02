package com.castmill.andromote.agent.video;

/** Receives encoded output from {@link ScreenStreamer}. */
public interface FrameSink {
  void videoConfig(String json);

  void videoFrame(int flags, long ptsUs, byte[] data, int offset, int length);

  /** True if the outbound queue is too full for non-key frames. */
  boolean congested();

  void error(String code, String message);
}
