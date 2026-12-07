package com.castmill.andromote.agent.files;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.castmill.andromote.agent.net.Frames;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Random;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class FileServiceTest {
  @Rule public TemporaryFolder tmp = new TemporaryFolder();

  static final class Recorder implements FileService.Sink {
    final LinkedBlockingQueue<JSONObject> events = new LinkedBlockingQueue<JSONObject>();
    final List<byte[]> frames = new ArrayList<byte[]>();

    @Override
    public void event(JSONObject event) {
      events.add(event);
    }

    @Override
    public synchronized boolean binary(byte[] frame) {
      frames.add(frame);
      return true;
    }

    @Override
    public long queuedBytes() {
      return 0;
    }

    JSONObject next() throws InterruptedException {
      JSONObject e = events.poll(5, TimeUnit.SECONDS);
      if (e == null) throw new AssertionError("no event");
      return e;
    }
  }

  private final Recorder sink = new Recorder();
  private final FileService fs = new FileService(sink);

  private JSONObject msg(String json) throws Exception {
    return new JSONObject(json);
  }

  private static void write(File f, byte[] data) throws Exception {
    FileOutputStream o = new FileOutputStream(f);
    o.write(data);
    o.close();
  }

  @Test
  public void pathNormalization() {
    assertEquals("/sdcard/b", PathUtil.normalize("/sdcard/./a/../b/"));
    assertEquals("/", PathUtil.normalize("/../.."));
    assertEquals("/a/b", PathUtil.normalize("//a///b"));
    assertNull(PathUtil.normalize("relative/path"));
    assertNull(PathUtil.normalize(""));
    assertNull(PathUtil.normalize(null));
    assertNull(PathUtil.normalize("/a\0b"));
    assertTrue(PathUtil.isRoot(PathUtil.normalize("/sdcard/..")));
    assertTrue(PathUtil.isValidName("a.txt"));
    assertFalse(PathUtil.isValidName(".."));
    assertFalse(PathUtil.isValidName("a/b"));
  }

  @Test
  public void listSortsDirectoriesFirst() throws Exception {
    File root = tmp.getRoot();
    assertTrue(new File(root, "zdir").mkdir());
    write(new File(root, "B.txt"), new byte[3]);
    write(new File(root, "a.txt"), new byte[1]);
    fs.handle(msg("{\"t\":\"fs_list\",\"req\":1,\"path\":\"" + root.getAbsolutePath() + "/x/..\"}"));
    JSONObject r = sink.next();
    assertEquals("fs_result", r.getString("t"));
    assertEquals(1, r.getInt("req"));
    assertTrue(r.getBoolean("ok"));
    JSONArray e = r.getJSONArray("entries");
    assertEquals("zdir", e.getJSONObject(0).getString("name"));
    assertTrue(e.getJSONObject(0).getBoolean("dir"));
    assertEquals("a.txt", e.getJSONObject(1).getString("name"));
    assertEquals("B.txt", e.getJSONObject(2).getString("name"));
    assertEquals(3, e.getJSONObject(2).getLong("size"));
    assertFalse(e.getJSONObject(2).getBoolean("link"));
  }

  @Test
  public void errors() throws Exception {
    fs.handle(msg("{\"t\":\"fs_list\",\"req\":2,\"path\":\"relative\"}"));
    assertEquals("invalid_path", sink.next().getString("error"));
    fs.handle(msg("{\"t\":\"fs_list\",\"req\":3,\"path\":\"" + tmp.getRoot() + "/missing\"}"));
    assertEquals("not_found", sink.next().getString("error"));
    fs.handle(msg("{\"t\":\"fs_delete\",\"req\":4,\"path\":\"/\"}"));
    assertEquals("invalid_path", sink.next().getString("error"));
    fs.handle(msg("{\"t\":\"fs_delete\",\"req\":5,\"path\":\"/tmp/../\"}"));
    assertEquals("invalid_path", sink.next().getString("error"));
    fs.handle(msg("{\"t\":\"fs_mkdir\",\"req\":6,\"path\":\"" + tmp.getRoot() + "\"}"));
    assertEquals("exists", sink.next().getString("error"));
  }

  @Test
  public void mkdirRenameDeleteRecursive() throws Exception {
    String base = tmp.getRoot().getAbsolutePath();
    fs.handle(msg("{\"t\":\"fs_mkdir\",\"req\":1,\"path\":\"" + base + "/d\"}"));
    assertTrue(sink.next().getBoolean("ok"));
    write(new File(base, "d/f"), new byte[10]);
    fs.handle(msg("{\"t\":\"fs_rename\",\"req\":2,\"from\":\"" + base + "/d\",\"to\":\"" + base + "/d/inner\"}"));
    assertEquals("invalid_path", sink.next().getString("error"));
    fs.handle(msg("{\"t\":\"fs_rename\",\"req\":3,\"from\":\"" + base + "/d\",\"to\":\"" + base + "/e\"}"));
    assertTrue(sink.next().getBoolean("ok"));
    assertTrue(new File(base, "e/f").isFile());
    fs.handle(msg("{\"t\":\"fs_delete\",\"req\":4,\"path\":\"" + base + "/e\"}"));
    assertTrue(sink.next().getBoolean("ok"));
    assertFalse(new File(base, "e").exists());
  }

  @Test
  public void uploadThenDownloadRoundTrip() throws Exception {
    String path = tmp.getRoot().getAbsolutePath() + "/up.bin";
    byte[] data = new byte[300 * 1024 + 5];
    new Random(1).nextBytes(data);
    fs.handle(msg("{\"t\":\"fs_upload\",\"req\":1,\"transfer\":8,\"path\":\"" + path + "\",\"size\":" + data.length + "}"));
    JSONObject ready = sink.next();
    assertEquals("fs_upload_ready", ready.getString("t"));
    assertEquals(8, ready.getInt("transfer"));
    // Send chunks out of order.
    List<Integer> offsets = new ArrayList<Integer>();
    for (int off = 0; off < data.length; off += Frames.MAX_FILE_CHUNK) offsets.add(off);
    java.util.Collections.reverse(offsets);
    for (int off : offsets) {
      int n = Math.min(Frames.MAX_FILE_CHUNK, data.length - off);
      fs.onFileData(Frames.fileData(8, off, data, off, n));
    }
    fs.handle(msg("{\"t\":\"fs_upload_end\",\"transfer\":8}"));
    JSONObject e;
    do {
      e = sink.next();
    } while ("fs_ack".equals(e.getString("t")));
    assertEquals("fs_upload_done", e.getString("t"));
    assertFalse(new File(tmp.getRoot(), ".up.bin.andromote-8.part").exists());

    // Exists without overwrite.
    fs.handle(msg("{\"t\":\"fs_upload\",\"req\":2,\"transfer\":9,\"path\":\"" + path + "\",\"size\":1}"));
    assertEquals("exists", sink.next().getString("error"));

    fs.handle(msg("{\"t\":\"fs_download\",\"req\":3,\"transfer\":10,\"path\":\"" + path + "\"}"));
    JSONObject start = sink.next();
    assertEquals("fs_download_start", start.getString("t"));
    assertEquals(data.length, start.getLong("size"));
    // Window: at most 1 MiB is sent without acks; this file fits, so all data arrives.
    JSONObject end = sink.next();
    assertEquals("fs_download_end", end.getString("t"));
    ByteArrayOutputStream got = new ByteArrayOutputStream();
    synchronized (sink) {
      for (byte[] f : sink.frames) {
        Frames.FileChunk c = Frames.parseFileData(f);
        assertEquals(10, c.transferId);
        assertEquals(got.size(), c.offset);
        assertTrue(c.dataLength <= Frames.MAX_FILE_CHUNK);
        got.write(c.buffer, c.dataOffset, c.dataLength);
      }
    }
    assertArrayEquals(data, got.toByteArray());
  }

  @Test
  public void downloadWaitsForAcks() throws Exception {
    File f = new File(tmp.getRoot(), "big.bin");
    write(f, new byte[(int) FileService.WINDOW * 2]);
    fs.handle(msg("{\"t\":\"fs_download\",\"req\":1,\"transfer\":3,\"path\":\"" + f + "\"}"));
    assertEquals("fs_download_start", sink.next().getString("t"));
    Thread.sleep(300);
    synchronized (sink) {
      assertEquals(FileService.WINDOW / FileService.DOWNLOAD_CHUNK, sink.frames.size());
    }
    fs.handle(msg("{\"t\":\"fs_ack\",\"transfer\":3,\"offset\":" + FileService.WINDOW * 2 + "}"));
    assertEquals("fs_download_end", sink.next().getString("t"));
  }

  @Test
  public void uploadSizeMismatchFailsAndCleansUp() throws Exception {
    String path = tmp.getRoot().getAbsolutePath() + "/short.bin";
    fs.handle(msg("{\"t\":\"fs_upload\",\"req\":1,\"transfer\":4,\"path\":\"" + path + "\",\"size\":10}"));
    sink.next();
    fs.onFileData(Frames.fileData(4, 0, new byte[4], 0, 4));
    fs.handle(msg("{\"t\":\"fs_upload_end\",\"transfer\":4}"));
    JSONObject e = sink.next();
    assertEquals("fs_transfer_error", e.getString("t"));
    assertEquals("io_error", e.getString("error"));
    assertFalse(new File(path).exists());
    assertEquals(0, tmp.getRoot().list().length);
  }

  @Test
  public void uploadRejectsOversizeAndCancel() throws Exception {
    String path = tmp.getRoot().getAbsolutePath() + "/x.bin";
    fs.handle(msg("{\"t\":\"fs_upload\",\"req\":1,\"transfer\":5,\"path\":\"" + path + "\",\"size\":"
        + (FileService.MAX_FILE + 1) + "}"));
    assertEquals("invalid_path", sink.next().getString("error"));
    fs.handle(msg("{\"t\":\"fs_upload\",\"req\":2,\"transfer\":6,\"path\":\"" + path + "\",\"size\":5}"));
    sink.next();
    fs.handle(msg("{\"t\":\"fs_upload\",\"req\":3,\"transfer\":6,\"path\":\"" + path + "2\",\"size\":5}"));
    assertEquals("busy", sink.next().getString("error"));
    fs.handle(msg("{\"t\":\"fs_cancel\",\"transfer\":6}"));
    assertEquals(0, tmp.getRoot().list().length);
  }
}
