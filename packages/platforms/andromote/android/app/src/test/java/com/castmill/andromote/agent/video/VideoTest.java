package com.castmill.andromote.agent.video;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class VideoTest {
  @Test
  public void fitSizeKeepsAspectAndMultipleOf16() {
    assertArrayEquals(new int[] {1280, 720}, VideoUtil.fitSize(1920, 1080, 1280));
    assertArrayEquals(new int[] {896, 1280}, VideoUtil.fitSize(1800, 2560, 1280));
    assertArrayEquals(new int[] {1920, 1088}, VideoUtil.fitSize(1920, 1080, 0)); // rounds to nearest
    assertArrayEquals(new int[] {800, 480}, VideoUtil.fitSize(800, 480, 4096));
    int[] odd = VideoUtil.fitSize(1366, 768, 1024);
    assertEquals(0, odd[0] % 16);
    assertEquals(0, odd[1] % 16);
    assertTrue(odd[0] <= 1024 && odd[1] <= 1024);
    assertArrayEquals(new int[] {16, 16}, VideoUtil.fitSize(4, 4, 1280));
  }

  @Test
  public void codecStringFromSps() {
    // 4-byte start code SPS (Constrained Baseline 4.1) followed by PPS.
    byte[] cfg = {0, 0, 0, 1, 0x67, 0x42, (byte) 0xC0, 0x29, (byte) 0x8D, 0, 0, 0, 1, 0x68, (byte) 0xCE};
    assertEquals("avc1.42C029", VideoUtil.codecString(cfg, 0, cfg.length));
    byte[] three = {0, 0, 1, 0x27, 0x64, 0x00, 0x1F, 0x11};
    assertEquals("avc1.64001F", VideoUtil.codecString(three, 0, three.length));
    assertNull(VideoUtil.codecString(new byte[] {0, 0, 0, 1, 0x68, 1, 2, 3}, 0, 8));
    assertNull(VideoUtil.codecString(new byte[] {0, 0, 1, 0x67, 0x42}, 0, 5));
  }

  @Test
  public void idrDetection() {
    assertTrue(VideoUtil.containsIdr(new byte[] {0, 0, 1, 0x65, 1}, 0, 5));
    assertFalse(VideoUtil.containsIdr(new byte[] {0, 0, 1, 0x41, 1}, 0, 5));
  }

  @Test
  public void settingsClampAndMerge() throws Exception {
    VideoSettings s = new VideoSettings("vp9", 99999, 1, 0);
    assertEquals("h264", s.codec);
    assertEquals(4096, s.maxSize);
    assertEquals(100_000, s.bitrate);
    assertEquals(1, s.fps);
    VideoSettings d = VideoSettings.defaults();
    VideoSettings b = d.merge(new JSONObject("{\"t\":\"video\",\"bitrate\":4000000}"));
    assertEquals(4_000_000, b.bitrate);
    assertFalse(d.needsRestart(b));
    VideoSettings j = d.merge(new JSONObject("{\"codec\":\"jpeg\"}"));
    assertEquals("jpeg", j.codec);
    assertEquals(1280, j.maxSize);
    assertTrue(d.needsRestart(j));
    assertTrue(d.needsRestart(d.merge(new JSONObject("{\"max_size\":720}"))));
  }

  @Test
  public void candidateSizesStartWithRequested() {
    int[] c = ScreenStreamer.candidateSizes(1280);
    assertEquals(1280, c[0]);
    for (int i = 1; i < c.length; i++) assertTrue(c[i] < c[i - 1]);
  }
}
