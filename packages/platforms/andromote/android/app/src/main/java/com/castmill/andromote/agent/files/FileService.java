package com.castmill.andromote.agent.files;

import com.castmill.andromote.agent.net.Frames;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * File operations requested by the viewer (fs_* CONTROL messages). Pure java.io, so it runs as
 * root in the agent and in JVM unit tests.
 */
public final class FileService {
  public static final long MAX_FILE = 2L * 1024 * 1024 * 1024;
  public static final long WINDOW = 1024 * 1024;
  public static final long UPLOAD_ACK_EVERY = 256 * 1024;
  // Fails a transfer only after this long without any progress (slow links are fine).
  static final long ACK_TIMEOUT_MS = 180_000;
  // Keep the outbound queue below the video congestion threshold so the screen stays usable
  // during downloads; small chunks let control/video frames interleave on slow links.
  static final long MAX_QUEUED = 32L * 1024;
  static final int DOWNLOAD_CHUNK = 16 * 1024;

  /** Output channel (the relay session). */
  public interface Sink {
    void event(JSONObject event);

    /** Sends a binary frame; returns false if the connection is gone. */
    boolean binary(byte[] frame);

    /** Bytes queued for sending. */
    long queuedBytes();
  }

  private final Sink sink;
  private final Map<Long, Download> downloads = new HashMap<Long, Download>();
  private final Map<Long, Upload> uploads = new HashMap<Long, Upload>();

  public FileService(Sink sink) {
    this.sink = sink;
  }

  /** Handles a CONTROL message whose type starts with {@code fs_}. */
  public void handle(JSONObject msg) {
    String t = msg.optString("t");
    long req = msg.optLong("req", 0);
    try {
      if ("fs_list".equals(t)) list(req, msg.optString("path"));
      else if ("fs_mkdir".equals(t)) mkdir(req, msg.optString("path"));
      else if ("fs_delete".equals(t)) delete(req, msg.optString("path"));
      else if ("fs_rename".equals(t)) rename(req, msg.optString("from"), msg.optString("to"));
      else if ("fs_download".equals(t)) download(req, msg.optLong("transfer", -1), msg.optString("path"));
      else if ("fs_upload".equals(t)) {
        upload(req, msg.optLong("transfer", -1), msg.optString("path"), msg.optLong("size", -1),
            msg.optBoolean("overwrite", false));
      } else if ("fs_upload_end".equals(t)) uploadEnd(msg.optLong("transfer", -1));
      else if ("fs_ack".equals(t)) ack(msg.optLong("transfer", -1), msg.optLong("offset", 0));
      else if ("fs_cancel".equals(t)) cancel(msg.optLong("transfer", -1));
    } catch (Throwable e) {
      fail(req, "io_error", e.getClass().getSimpleName());
    }
  }

  // ------------------------------------------------------------ simple ops

  void list(long req, String path) throws Exception {
    String p = PathUtil.normalize(path);
    if (p == null) {
      fail(req, "invalid_path", "path must be absolute");
      return;
    }
    File dir = new File(p);
    if (!dir.exists()) {
      fail(req, "not_found", "no such directory");
      return;
    }
    if (!dir.isDirectory()) {
      fail(req, "invalid_path", "not a directory");
      return;
    }
    File[] children = dir.listFiles();
    if (children == null) {
      fail(req, "permission_denied", "cannot list directory");
      return;
    }
    List<File> sorted = new ArrayList<File>(Arrays.asList(children));
    Collections.sort(sorted, DIRS_FIRST);
    JSONArray entries = new JSONArray();
    for (File f : sorted) {
      JSONObject e = new JSONObject();
      boolean isDir = f.isDirectory();
      e.put("name", f.getName());
      e.put("dir", isDir);
      e.put("size", isDir ? 0 : f.length());
      e.put("mtime", f.lastModified());
      e.put("link", isSymlink(f));
      entries.put(e);
    }
    JSONObject r = ok(req);
    r.put("path", p);
    r.put("entries", entries);
    sink.event(r);
  }

  static final Comparator<File> DIRS_FIRST =
      new Comparator<File>() {
        @Override
        public int compare(File a, File b) {
          boolean da = a.isDirectory();
          boolean db = b.isDirectory();
          if (da != db) return da ? -1 : 1;
          int c = a.getName().toLowerCase(Locale.ROOT).compareTo(b.getName().toLowerCase(Locale.ROOT));
          return c != 0 ? c : a.getName().compareTo(b.getName());
        }
      };

  static boolean isSymlink(File f) {
    try {
      File parent = f.getParentFile();
      File canonParent = parent == null ? null : parent.getCanonicalFile();
      File candidate = canonParent == null ? f : new File(canonParent, f.getName());
      return !candidate.getCanonicalFile().equals(candidate.getAbsoluteFile());
    } catch (IOException e) {
      return false;
    }
  }

  void mkdir(long req, String path) throws Exception {
    String p = PathUtil.normalize(path);
    if (p == null || PathUtil.isRoot(p)) {
      fail(req, "invalid_path", "invalid path");
      return;
    }
    File dir = new File(p);
    if (dir.exists()) {
      fail(req, "exists", "already exists");
      return;
    }
    File parent = dir.getParentFile();
    if (parent == null || !parent.isDirectory()) {
      fail(req, "not_found", "parent directory missing");
      return;
    }
    if (!dir.mkdir()) {
      fail(req, parent.canWrite() ? "io_error" : "permission_denied", "mkdir failed");
      return;
    }
    JSONObject r = ok(req);
    r.put("path", p);
    sink.event(r);
  }

  void delete(long req, String path) throws Exception {
    String p = PathUtil.normalize(path);
    if (path == null || path.trim().length() == 0 || p == null || PathUtil.isRoot(p)) {
      fail(req, "invalid_path", "refusing to delete this path");
      return;
    }
    File f = new File(p);
    if (!f.exists() && !isSymlink(f)) {
      fail(req, "not_found", "no such file");
      return;
    }
    if (!deleteRecursive(f)) {
      File parent = f.getParentFile();
      fail(req, parent != null && parent.canWrite() ? "io_error" : "permission_denied", "delete failed");
      return;
    }
    JSONObject r = ok(req);
    r.put("path", p);
    sink.event(r);
  }

  static boolean deleteRecursive(File f) {
    // Never follow symlinked directories; delete the link itself.
    if (f.isDirectory() && !isSymlink(f)) {
      File[] children = f.listFiles();
      if (children != null) {
        for (File c : children) deleteRecursive(c);
      }
    }
    return f.delete();
  }

  void rename(long req, String from, String to) throws Exception {
    String a = PathUtil.normalize(from);
    String b = PathUtil.normalize(to);
    if (a == null || b == null || PathUtil.isRoot(a) || PathUtil.isRoot(b)) {
      fail(req, "invalid_path", "invalid path");
      return;
    }
    File src = new File(a);
    File dst = new File(b);
    if (!src.exists()) {
      fail(req, "not_found", "no such file");
      return;
    }
    if (dst.exists()) {
      fail(req, "exists", "target exists");
      return;
    }
    if (b.startsWith(a + "/")) {
      fail(req, "invalid_path", "cannot move a directory into itself");
      return;
    }
    if (!src.renameTo(dst)) {
      // Different file systems (e.g. /sdcard and /data): copy files, not directories.
      if (!src.isFile() || !copy(src, dst) || !src.delete()) {
        fail(req, "io_error", "rename failed");
        return;
      }
    }
    JSONObject r = ok(req);
    r.put("from", a);
    r.put("to", b);
    sink.event(r);
  }

  static boolean copy(File src, File dst) {
    InputStream in = null;
    OutputStream out = null;
    try {
      in = new FileInputStream(src);
      out = new FileOutputStream(dst);
      byte[] buf = new byte[64 * 1024];
      int n;
      while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
      return true;
    } catch (IOException e) {
      if (!dst.delete()) dst.deleteOnExit();
      return false;
    } finally {
      closeQuietly(in);
      closeQuietly(out);
    }
  }

  // ------------------------------------------------------------ downloads

  private final class Download extends Thread {
    final long req;
    final long id;
    final File file;
    volatile boolean cancelled;
    long sent;
    long acked;

    Download(long req, long id, File file) {
      super("andromote-download");
      setDaemon(true);
      this.req = req;
      this.id = id;
      this.file = file;
    }

    @Override
    public void run() {
      RandomAccessFile in = null;
      try {
        in = new RandomAccessFile(file, "r");
        long size = in.length();
        JSONObject start = event("fs_download_start");
        start.put("req", req);
        start.put("transfer", id);
        start.put("size", size);
        sink.event(start);
        byte[] buf = new byte[DOWNLOAD_CHUNK];
        while (!cancelled) {
          if (!awaitWindow()) return;
          int n = in.read(buf);
          if (n <= 0) break;
          if (!sink.binary(Frames.fileData(id, sent, buf, 0, n))) return;
          synchronized (this) {
            sent += n;
          }
        }
        if (!cancelled) {
          JSONObject end = event("fs_download_end");
          end.put("transfer", id);
          sink.event(end);
        }
      } catch (Throwable e) {
        if (!cancelled) transferError(id, "io_error");
      } finally {
        closeQuietly(in);
        synchronized (FileService.this) {
          downloads.remove(id);
        }
      }
    }

    private synchronized boolean awaitWindow() throws InterruptedException {
      long deadline = System.currentTimeMillis() + ACK_TIMEOUT_MS;
      long lastAcked = acked;
      long lastQueued = sink.queuedBytes();
      while (!cancelled && (sent - acked >= WINDOW || lastQueued > MAX_QUEUED)) {
        long now = System.currentTimeMillis();
        if (acked != lastAcked) {
          lastAcked = acked;
          deadline = now + ACK_TIMEOUT_MS;
        }
        if (now >= deadline) {
          transferError(id, "timeout");
          return false;
        }
        wait(Math.min(deadline - now, 50));
        long queued = sink.queuedBytes();
        if (queued < lastQueued) deadline = System.currentTimeMillis() + ACK_TIMEOUT_MS;
        lastQueued = queued;
      }
      return !cancelled;
    }

    synchronized void ack(long offset) {
      if (offset > acked) acked = offset;
      notifyAll();
    }

    synchronized void cancelTransfer() {
      cancelled = true;
      notifyAll();
    }
  }

  void download(long req, long transfer, String path) throws Exception {
    String p = PathUtil.normalize(path);
    if (p == null || transfer < 0) {
      fail(req, "invalid_path", "invalid path");
      return;
    }
    File f = new File(p);
    if (!f.exists()) {
      fail(req, "not_found", "no such file");
      return;
    }
    if (!f.isFile()) {
      fail(req, "invalid_path", "not a file");
      return;
    }
    if (!f.canRead()) {
      fail(req, "permission_denied", "cannot read file");
      return;
    }
    if (f.length() > MAX_FILE) {
      fail(req, "invalid_path", "file larger than 2 GiB");
      return;
    }
    Download d;
    synchronized (this) {
      if (downloads.containsKey(transfer) || uploads.containsKey(transfer)) {
        fail(req, "busy", "transfer id in use");
        return;
      }
      d = new Download(req, transfer, f);
      downloads.put(transfer, d);
    }
    d.start();
  }

  void ack(long transfer, long offset) {
    Download d;
    synchronized (this) {
      d = downloads.get(transfer);
    }
    if (d != null) d.ack(offset);
  }

  // ------------------------------------------------------------ uploads

  private static final class Upload {
    final long id;
    final File target;
    final File temp;
    final long size;
    final boolean overwrite;
    final RandomAccessFile out;
    long received;
    long lastAck;

    Upload(long id, File target, File temp, long size, boolean overwrite) throws IOException {
      this.id = id;
      this.target = target;
      this.temp = temp;
      this.size = size;
      this.overwrite = overwrite;
      this.out = new RandomAccessFile(temp, "rw");
    }
  }

  void upload(long req, long transfer, String path, long size, boolean overwrite) throws Exception {
    String p = PathUtil.normalize(path);
    if (p == null || PathUtil.isRoot(p) || transfer < 0) {
      fail(req, "invalid_path", "invalid path");
      return;
    }
    if (size < 0 || size > MAX_FILE) {
      fail(req, "invalid_path", "size must be 0..2 GiB");
      return;
    }
    File target = new File(p);
    if (target.isDirectory()) {
      fail(req, "exists", "a directory with this name exists");
      return;
    }
    if (target.exists() && !overwrite) {
      fail(req, "exists", "file exists");
      return;
    }
    File parent = target.getParentFile();
    if (parent == null || !parent.isDirectory()) {
      fail(req, "not_found", "parent directory missing");
      return;
    }
    synchronized (this) {
      if (downloads.containsKey(transfer) || uploads.containsKey(transfer)) {
        fail(req, "busy", "transfer id in use");
        return;
      }
    }
    File temp = new File(parent, "." + target.getName() + ".andromote-" + transfer + ".part");
    Upload u;
    try {
      u = new Upload(transfer, target, temp, size, overwrite);
    } catch (IOException e) {
      fail(req, parent.canWrite() ? "io_error" : "permission_denied", "cannot create file");
      return;
    }
    synchronized (this) {
      uploads.put(transfer, u);
    }
    JSONObject r = event("fs_upload_ready");
    r.put("req", req);
    r.put("transfer", transfer);
    sink.event(r);
  }

  /** Handles an incoming FILE_DATA frame. */
  public void onFileData(byte[] frame) {
    Frames.FileChunk c;
    try {
      c = Frames.parseFileData(frame);
    } catch (IllegalArgumentException e) {
      return;
    }
    Upload u;
    synchronized (this) {
      u = uploads.get(c.transferId);
    }
    if (u == null) return;
    try {
      if (c.offset < 0 || c.offset + c.dataLength > u.size) {
        abortUpload(u, "io_error");
        return;
      }
      u.out.seek(c.offset);
      u.out.write(c.buffer, c.dataOffset, c.dataLength);
      u.received = Math.max(u.received, c.offset + c.dataLength);
      if (u.received - u.lastAck >= UPLOAD_ACK_EVERY) {
        u.lastAck = u.received;
        sendAck(u);
      }
    } catch (IOException e) {
      abortUpload(u, "io_error");
    }
  }

  private void sendAck(Upload u) {
    try {
      JSONObject a = event("fs_ack");
      a.put("transfer", u.id);
      a.put("offset", u.received);
      sink.event(a);
    } catch (Exception ignored) {
      // JSON cannot fail here
    }
  }

  void uploadEnd(long transfer) throws Exception {
    Upload u;
    synchronized (this) {
      u = uploads.get(transfer);
    }
    if (u == null) {
      transferError(transfer, "not_found");
      return;
    }
    try {
      u.out.close();
      if (u.temp.length() != u.size) {
        abortUpload(u, "io_error");
        return;
      }
      if (u.target.exists() && u.overwrite && !u.target.delete()) {
        abortUpload(u, "permission_denied");
        return;
      }
      if (!u.temp.renameTo(u.target)) {
        abortUpload(u, "io_error");
        return;
      }
    } catch (IOException e) {
      abortUpload(u, "io_error");
      return;
    }
    synchronized (this) {
      uploads.remove(transfer);
    }
    if (u.received != u.lastAck) {
      u.lastAck = u.received;
      sendAck(u);
    }
    JSONObject done = event("fs_upload_done");
    done.put("transfer", transfer);
    sink.event(done);
  }

  private void abortUpload(Upload u, String error) {
    synchronized (this) {
      uploads.remove(u.id);
    }
    closeQuietly(u.out);
    if (u.temp.exists() && !u.temp.delete()) u.temp.deleteOnExit();
    transferError(u.id, error);
  }

  // ------------------------------------------------------------ cancel

  void cancel(long transfer) {
    Download d;
    Upload u;
    synchronized (this) {
      d = downloads.remove(transfer);
      u = uploads.remove(transfer);
    }
    if (d != null) d.cancelTransfer();
    if (u != null) {
      closeQuietly(u.out);
      if (u.temp.exists() && !u.temp.delete()) u.temp.deleteOnExit();
    }
  }

  /** Cancels every transfer (session ended). */
  public void cancelAll() {
    List<Long> ids = new ArrayList<Long>();
    synchronized (this) {
      ids.addAll(downloads.keySet());
      ids.addAll(uploads.keySet());
    }
    for (Long id : ids) cancel(id);
  }

  // ------------------------------------------------------------ helpers

  private static JSONObject event(String t) throws Exception {
    JSONObject o = new JSONObject();
    o.put("t", t);
    return o;
  }

  private static JSONObject ok(long req) throws Exception {
    JSONObject o = event("fs_result");
    o.put("req", req);
    o.put("ok", true);
    return o;
  }

  private void fail(long req, String error, String message) {
    try {
      JSONObject o = event("fs_result");
      o.put("req", req);
      o.put("ok", false);
      o.put("error", error);
      o.put("message", message);
      sink.event(o);
    } catch (Exception ignored) {
      // JSON cannot fail here
    }
  }

  private void transferError(long transfer, String error) {
    try {
      JSONObject o = event("fs_transfer_error");
      o.put("transfer", transfer);
      o.put("error", error);
      sink.event(o);
    } catch (Exception ignored) {
      // JSON cannot fail here
    }
  }

  static void closeQuietly(java.io.Closeable c) {
    if (c == null) return;
    try {
      c.close();
    } catch (Throwable ignored) {
      // ignore
    }
  }
}
