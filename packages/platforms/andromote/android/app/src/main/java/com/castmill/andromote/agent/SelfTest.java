package com.castmill.andromote.agent;

import android.os.Build;
import android.os.Looper;
import android.view.KeyEvent;
import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.agent.files.FileService;
import com.castmill.andromote.agent.input.InputController;
import com.castmill.andromote.agent.net.Frames;
import com.castmill.andromote.agent.sys.ClipboardCompat;
import com.castmill.andromote.agent.sys.DisplayInfo;
import com.castmill.andromote.agent.sys.Displays;
import com.castmill.andromote.agent.video.FrameSink;
import com.castmill.andromote.agent.video.ScreenStreamer;
import com.castmill.andromote.agent.video.VideoSettings;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import org.json.JSONObject;

/**
 * Offline self-test ({@code --selftest <outdir>}): display info, ~2 s of H.264, one JPEG frame,
 * a tap and a key, clipboard round trip and a /sdcard listing. Prints and writes selftest.json.
 */
final class SelfTest {
  private SelfTest() {}

  /** Collects encoder output into a file. */
  static final class FileSink implements FrameSink {
    final FileOutputStream out;
    final boolean firstOnly;
    volatile String config;
    volatile int frames;
    volatile int keyFrames;
    volatile long bytes;
    volatile String lastError;

    FileSink(File f, boolean firstOnly) throws IOException {
      this.out = new FileOutputStream(f);
      this.firstOnly = firstOnly;
    }

    @Override
    public void videoConfig(String json) {
      config = json;
    }

    @Override
    public synchronized void videoFrame(int flags, long ptsUs, byte[] data, int offset, int length) {
      if (firstOnly && frames > 0) return;
      try {
        out.write(data, offset, length);
      } catch (IOException e) {
        lastError = "write: " + e.getMessage();
      }
      frames++;
      bytes += length;
      if ((flags & Frames.FLAG_KEY) != 0) keyFrames++;
    }

    @Override
    public boolean congested() {
      return false;
    }

    @Override
    public boolean slow(int bitrate) {
      return false;
    }

    @Override
    public void error(String code, String message) {
      lastError = code + ": " + message;
    }

    void close() {
      try {
        out.close();
      } catch (IOException ignored) {
        // ignore
      }
    }
  }

  static int run(Args args) {
    File out = new File(args.selftestDir);
    if (!out.isDirectory() && !out.mkdirs()) {
      System.err.println("cannot create " + out);
      return 2;
    }
    try {
      Looper.prepareMainLooper();
    } catch (Throwable ignored) {
      // already prepared
    }
    AgentLog.init(out, true);
    JSONObject r = new JSONObject();
    boolean allOk = true;
    try {
      r.put("agent_version", BuildConfig.AGENT_VERSION);
      r.put("sdk_int", Build.VERSION.SDK_INT);
      r.put("uid", android.os.Process.myUid());
      r.put("model", Build.MANUFACTURER + " " + Build.MODEL);

      final DisplayInfo info = Displays.get();
      r.put("display", info.toString());
      System.out.println("display: " + info);

      // H.264
      boolean h264 = ScreenStreamer.hasH264Encoder();
      r.put("h264_encoder", h264);
      FileSink hs = new FileSink(new File(out, "capture.h264"), false);
      final ScreenStreamer s =
          new ScreenStreamer(hs, new VideoSettings("h264", 1280, 2_000_000, 24));
      // Exercise the encoder's runtime parameter changes, as a live session does.
      Thread tweaks =
          new Thread(
              new Runnable() {
                @Override
                public void run() {
                  try {
                    Thread.sleep(1500);
                    AgentLog.i("selftest: requesting key frame");
                    s.requestKeyframe();
                    Thread.sleep(1000);
                    AgentLog.i("selftest: lowering bitrate");
                    s.update(new VideoSettings("h264", 1280, 1_000_000, 24));
                  } catch (InterruptedException ignored) {
                    // capture ended
                  }
                }
              },
              "andromote-selftest-tweaks");
      tweaks.start();
      s.captureForSelfTest(4500);
      tweaks.interrupt();
      hs.close();
      JSONObject h = new JSONObject();
      h.put("frames", hs.frames);
      h.put("key_frames", hs.keyFrames);
      h.put("bytes", hs.bytes);
      h.put("config", hs.config != null ? new JSONObject(hs.config) : JSONObject.NULL);
      h.put("error", hs.lastError != null ? hs.lastError : JSONObject.NULL);
      h.put("mirror", s.mirrorMethod() != null ? s.mirrorMethod() : JSONObject.NULL);
      r.put("h264", h);
      String codecString = hs.config != null ? new JSONObject(hs.config).optString("codec_string") : "";
      System.out.println("h264: " + hs.frames + " frames (" + hs.keyFrames + " key), " + hs.bytes
          + " bytes, codec_string " + codecString + ", via " + s.mirrorMethod() + ", config " + hs.config);
      allOk &= hs.frames > 0 && hs.keyFrames > 0 && codecString.startsWith("avc1.")
          && hs.lastError == null;

      // JPEG
      FileSink js = new FileSink(new File(out, "frame.jpg"), true);
      ScreenStreamer j = new ScreenStreamer(js, new VideoSettings("jpeg", 1280, 2_000_000, 5));
      j.captureForSelfTest(2000);
      js.close();
      JSONObject jj = new JSONObject();
      jj.put("frames", js.frames);
      jj.put("bytes", js.bytes);
      jj.put("config", js.config != null ? new JSONObject(js.config) : JSONObject.NULL);
      jj.put("error", js.lastError != null ? js.lastError : JSONObject.NULL);
      jj.put("mirror", j.mirrorMethod() != null ? j.mirrorMethod() : JSONObject.NULL);
      r.put("jpeg", jj);
      System.out.println("jpeg: " + js.bytes + " bytes, via " + j.mirrorMethod() + ", config " + js.config);
      allOk &= js.bytes > 0;

      // Input
      ClipboardCompat clipboard = new ClipboardCompat();
      InputController input =
          new InputController(
              new InputController.DisplaySource() {
                @Override
                public DisplayInfo display() {
                  return info;
                }
              },
              clipboard);
      boolean key = input.press(Build.VERSION.SDK_INT >= 20 ? InputController.KEYCODE_WAKEUP : KeyEvent.KEYCODE_SHIFT_LEFT, 0);
      boolean down = input.touch("down", 0, 0.5, 0.5);
      boolean up = input.touch("up", 0, 0.5, 0.5);
      r.put("input_key", key);
      r.put("input_tap", down && up);
      System.out.println("input: key " + key + ", tap " + (down && up));
      allOk &= key && down && up;

      // Clipboard
      String expected = "andromote-selftest-" + System.currentTimeMillis();
      String got = null;
      String clipError = null;
      try {
        clipboard.setText(expected);
        got = clipboard.getText();
      } catch (Throwable t) {
        clipError = t.getClass().getSimpleName() + ": " + t.getMessage();
        Throwable cause = t.getCause();
        while (cause != null && cause.getCause() != null) cause = cause.getCause();
        if (cause != null) clipError += " <- " + cause;
      }
      clipboard.close();
      boolean clipOk = expected.equals(got);
      r.put("clipboard", clipOk);
      if (clipError != null) r.put("clipboard_error", clipError);
      System.out.println("clipboard round trip: " + clipOk + (clipError != null ? " (" + clipError + ")" : ""));
      allOk &= clipOk;

      // Files
      final JSONObject[] listing = new JSONObject[1];
      FileService fs =
          new FileService(
              new FileService.Sink() {
                @Override
                public void event(JSONObject event) {
                  listing[0] = event;
                }

                @Override
                public boolean binary(byte[] frame) {
                  return true;
                }

                @Override
                public long queuedBytes() {
                  return 0;
                }
              });
      JSONObject req = new JSONObject();
      req.put("t", "fs_list");
      req.put("req", 1);
      req.put("path", "/sdcard");
      fs.handle(req);
      boolean listOk = listing[0] != null && listing[0].optBoolean("ok");
      int count = listOk ? listing[0].optJSONArray("entries").length() : -1;
      r.put("fs_list_sdcard", count);
      System.out.println("fs_list /sdcard: " + (listOk ? count + " entries" : String.valueOf(listing[0])));
      allOk &= listOk;

      r.put("ok", allOk);
    } catch (Throwable t) {
      allOk = false;
      AgentLog.e("selftest failed", t);
      try {
        r.put("ok", false);
        r.put("error", t.toString());
      } catch (Exception ignored) {
        // ignore
      }
    }
    FileModes.writePrivate(new File(out, "selftest.json"), r.toString());
    FileModes.chmod(new File(out, "selftest.json"), 0644);
    System.out.println("selftest " + (allOk ? "PASSED" : "FAILED"));
    return allOk ? 0 : 1;
  }
}
