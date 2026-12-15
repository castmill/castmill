package com.castmill.andromote.agent.net;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class FramesTest {
  @Test
  public void jsonFrameHasTypeByteAndUtf8Payload() {
    byte[] f = Frames.json(Frames.EVENT, "{\"t\":\"pong\",\"x\":\"å\"}");
    assertEquals(0x11, Frames.type(f));
    assertEquals("{\"t\":\"pong\",\"x\":\"å\"}", Frames.text(f));
  }

  @Test
  public void videoFrameLayout() {
    byte[] data = {9, 8, 7, 6};
    byte[] f = Frames.videoFrame(Frames.FLAG_KEY | Frames.FLAG_CONFIG, 0x0102030405060708L, data, 1, 2);
    assertArrayEquals(new byte[] {0x02, 0x03, 1, 2, 3, 4, 5, 6, 7, 8, 8, 7}, f);
  }

  @Test
  public void fileDataRoundTrip() {
    byte[] chunk = {1, 2, 3};
    byte[] f = Frames.fileData(0xFFFFFFFEL, 5_000_000_000L, chunk, 0, 3);
    assertEquals(0x20, f[0]);
    assertEquals(16, f.length);
    Frames.FileChunk c = Frames.parseFileData(f);
    assertEquals(0xFFFFFFFEL, c.transferId);
    assertEquals(5_000_000_000L, c.offset);
    assertEquals(3, c.dataLength);
    assertEquals(13, c.dataOffset);
    assertEquals(3, c.buffer[c.dataOffset + 2]);
  }

  @Test(expected = IllegalArgumentException.class)
  public void shortFileDataIsRejected() {
    Frames.parseFileData(new byte[] {0x20, 0, 0, 0, 1});
  }

  @Test
  public void emptyFrameHasNoType() {
    assertEquals(-1, Frames.type(new byte[0]));
  }
}
