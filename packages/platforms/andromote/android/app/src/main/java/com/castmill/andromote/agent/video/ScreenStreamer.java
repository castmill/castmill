package com.castmill.andromote.agent.video;

import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.media.Image;
import android.media.ImageReader;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Bundle;
import android.view.Surface;
import com.castmill.andromote.agent.AgentLog;
import com.castmill.andromote.agent.net.Frames;
import com.castmill.andromote.agent.sys.DisplayInfo;
import com.castmill.andromote.agent.sys.Displays;
import com.castmill.andromote.agent.sys.ScreenMirror;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import org.json.JSONObject;

/**
 * Captures display 0 through a hidden virtual display ({@link ScreenMirror}: SurfaceControl, or
 * DisplayManager on Android 14+) and encodes it as H.264
 * (MediaCodec, surface input) or JPEG (ImageReader). Restarts on rotation/size changes, retries a
 * failing H.264 encoder and falls back to JPEG if it keeps failing (see {@link EncoderHealth}).
 */
public final class ScreenStreamer implements Runnable {
  private static final String MIME = "video/avc";
  private static final int[] FALLBACK_SIZES = {1920, 1600, 1280, 1024, 800, 640};
  private static final long DISPLAY_CHECK_MS = 500;
  private static final long FIRST_FRAME_TIMEOUT_MS = 10_000;

  private final FrameSink sink;
  /** What the viewer asked for. */
  private volatile VideoSettings requested;
  /** What is encoded: {@link #requested}, or the current level in automatic mode. */
  private volatile VideoSettings settings;
  private volatile AutoQuality auto;
  private volatile boolean running;
  private volatile boolean restart;
  private volatile boolean keyframe;
  private volatile boolean bitrateChanged;
  private volatile boolean remoteCongestion;
  private final RateController rate;
  private volatile boolean h264Failed;
  private final EncoderHealth health = new EncoderHealth();
  /** Learned for the process: runtime encoder parameter changes break the encoder. */
  private static volatile boolean paramsUnsafe;
  /** When a runtime parameter change was last applied (0 = none since the encoder started). */
  private volatile long paramsChangedAt;
  /** Whether the current or last H.264 run produced frames. */
  private volatile boolean h264Produced;
  /** Bitrate the current encoder was configured with or last set to. */
  private int codecBitrate;
  private volatile DisplayInfo current;
  /** Capture API used by the last mirror ({@link ScreenMirror#method}), or null. */
  private volatile String lastMirror;
  private Thread thread;

  /** {@link ScreenMirror#SURFACE_CONTROL} or {@link ScreenMirror#DISPLAY_MANAGER}, or null. */
  public String mirrorMethod() {
    return lastMirror;
  }

  public ScreenStreamer(FrameSink sink, VideoSettings settings) {
    this.sink = sink;
    this.requested = settings;
    if (settings.auto) {
      auto = new AutoQuality();
      settings = settings.withLevel(auto.level());
    }
    this.settings = settings;
    this.rate = new RateController(settings.bitrate);
  }

  public static boolean hasH264Encoder() {
    try {
      for (int i = 0; i < MediaCodecList.getCodecCount(); i++) {
        MediaCodecInfo info = MediaCodecList.getCodecInfoAt(i);
        if (!info.isEncoder()) continue;
        for (String t : info.getSupportedTypes()) if (MIME.equalsIgnoreCase(t)) return true;
      }
    } catch (Throwable t) {
      AgentLog.w("codec list failed", t);
    }
    return false;
  }

  public synchronized void start() {
    if (thread != null) return;
    running = true;
    thread = new Thread(this, "andromote-video");
    thread.start();
  }

  public void stop() {
    Thread t;
    synchronized (this) {
      running = false;
      t = thread;
      thread = null;
    }
    if (t != null) {
      try {
        t.join(5000);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
    }
  }

  public void requestKeyframe() {
    keyframe = true;
  }

  /** The relay is dropping frames for a slow viewer: lower the bitrate. */
  public void congestion() {
    remoteCongestion = true;
  }

  public int currentBitrate() {
    return rate.bitrate();
  }

  public DisplayInfo display() {
    return current;
  }

  /** The settings the viewer requested (merge CONTROL "video" into these). */
  public VideoSettings settings() {
    return requested;
  }

  public synchronized void update(VideoSettings next) {
    requested = next;
    if (!next.auto) {
      auto = null;
      apply(next, false);
      return;
    }
    if (auto == null) auto = new AutoQuality();
    apply(next.withLevel(auto.level()), false);
  }

  /** Automatic quality: switches level when the bitrate the link carries calls for it. */
  private synchronized void autoTick(long now) {
    AutoQuality a = auto;
    if (a == null) return;
    AutoQuality.Level level = a.update(now, rate.bitrate());
    if (level == null) return;
    AgentLog.i("auto quality " + level.name + " at " + (rate.bitrate() / 1000) + " kbps");
    apply(requested.withLevel(level), true);
  }

  private void apply(VideoSettings next, boolean gradual) {
    VideoSettings prev = settings;
    settings = next;
    if ("h264".equals(next.codec) && !"h264".equals(prev.codec)) h264Failed = false;
    if (prev.needsRestart(next)) {
      restart = true;
    }
    if (prev.bitrate != next.bitrate) {
      if (gradual) rate.setCeiling(next.bitrate);
      else rate.setTarget(next.bitrate, System.currentTimeMillis());
      bitrateChanged = true;
    }
  }

  /** Name of the automatic level in use, or null for manual settings. */
  private String autoLevel() {
    AutoQuality a = auto;
    return a != null ? a.level().name : null;
  }

  @Override
  public void run() {
    String lastError = null;
    while (running) {
      boolean h264 = "h264".equals(settings.codec) && !h264Failed;
      try {
        DisplayInfo info = Displays.get();
        current = info;
        restart = false;
        if (h264) runH264(info);
        else runJpeg(info);
        lastError = null;
      } catch (Throwable t) {
        String msg = t.getClass().getSimpleName() + ": " + t.getMessage();
        if (h264) {
          long now = System.currentTimeMillis();
          if (!paramsUnsafe && EncoderHealth.blameParams(now, paramsChangedAt)) {
            paramsUnsafe = true;
            AgentLog.w("encoder failed after a parameter change; applying changes by restarting it");
          }
          // Retry an encoder that worked (transient hardware errors); fall back if it never did.
          if (h264Produced && health.failure(now)) {
            AgentLog.e("H.264 capture failed, restarting the encoder", t);
            sleep(500);
          } else {
            AgentLog.e("H.264 capture failed, falling back to JPEG", t);
            h264Failed = true;
            sink.error("capture_fallback", msg);
          }
        } else {
          AgentLog.e("capture failed", t);
          if (!msg.equals(lastError)) sink.error("capture_failed", msg);
          lastError = msg;
          sleep(3000);
        }
      }
    }
  }

  // ---------------------------------------------------------------- H.264

  private MediaFormat format(int w, int h, VideoSettings s) {
    MediaFormat f = MediaFormat.createVideoFormat(MIME, w, h);
    f.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
    codecBitrate = rate.bitrate();
    f.setInteger(MediaFormat.KEY_BIT_RATE, codecBitrate);
    f.setInteger(MediaFormat.KEY_FRAME_RATE, s.fps);
    f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 10);
    f.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000);
    if (Build.VERSION.SDK_INT >= 29) f.setFloat("max-fps-to-encoder", s.fps);
    return f;
  }

  private void runH264(DisplayInfo info) throws Exception {
    VideoSettings s = settings;
    h264Produced = false;
    paramsChangedAt = 0;
    MediaCodec codec = null;
    Surface surface = null;
    int w = 0;
    int h = 0;
    Exception lastError = null;
    for (int max : candidateSizes(s.maxSize)) {
      int[] size = VideoUtil.fitSize(info.width, info.height, max);
      try {
        codec = MediaCodec.createEncoderByType(MIME);
        codec.configure(format(size[0], size[1], s), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        surface = codec.createInputSurface();
        codec.start();
        w = size[0];
        h = size[1];
        break;
      } catch (Exception e) {
        AgentLog.w("encoder config " + size[0] + "x" + size[1] + " failed: " + e);
        lastError = e;
        if (surface != null) surface.release();
        surface = null;
        if (codec != null) codec.release();
        codec = null;
      }
    }
    if (codec == null) throw lastError != null ? lastError : new IllegalStateException("no encoder");
    ScreenMirror display = null;
    try {
      display = ScreenMirror.create(surface, info, w, h);
      lastMirror = display.method;
      AgentLog.i("H.264 capture " + w + "x" + h + " of " + info + " via " + display.method);
      drain(codec, info, w, h);
    } finally {
      if (display != null) display.release();
      try {
        codec.stop();
      } catch (Throwable ignored) {
        // already stopped
      }
      codec.release();
      surface.release();
    }
  }

  static int[] candidateSizes(int maxSize) {
    int n = 1;
    for (int s : FALLBACK_SIZES) if (s < maxSize) n++;
    int[] out = new int[n];
    out[0] = maxSize;
    int i = 1;
    for (int s : FALLBACK_SIZES) if (s < maxSize) out[i++] = s;
    return out;
  }

  @SuppressWarnings("deprecation")
  private void drain(MediaCodec codec, DisplayInfo info, int w, int h) throws Exception {
    MediaCodec.BufferInfo bi = new MediaCodec.BufferInfo();
    ByteBuffer[] outBufs = Build.VERSION.SDK_INT < 21 ? codec.getOutputBuffers() : null;
    byte[] config = null;
    sentConfig = null;
    boolean dropping = false;
    boolean gotFrame = false;
    long started = System.currentTimeMillis();
    long lastCheck = started;
    long lastKeyRequest = 0;
    while (running && !restart) {
      long now = System.currentTimeMillis();
      if (keyframe) {
        if (!paramsUnsafe) {
          keyframe = false;
          requestSync(codec);
        } else if (now - started >= EncoderHealth.MIN_RESTART_KEY_MS) {
          // A restarted encoder starts with a key frame.
          keyframe = false;
          return;
        }
      }
      boolean lower = remoteCongestion;
      remoteCongestion = false;
      boolean changed = bitrateChanged;
      bitrateChanged = false;
      boolean slow = sink.slow(rate.bitrate());
      if (lower || slow) changed |= rate.congestion(now);
      else if (!sink.congested()) changed |= rate.tick(now);
      if (paramsUnsafe) {
        if (EncoderHealth.restartForBitrate(codecBitrate, rate.bitrate(), now - started)) {
          AgentLog.i("restarting encoder for " + (rate.bitrate() / 1000) + " kbps");
          return;
        }
      } else if (changed) {
        setBitrate(codec, rate.bitrate());
      }
      autoTick(now);
      if (dropping && now - lastKeyRequest > 1000 && !sink.congested()) {
        // The backlog was acknowledged: resume with a key frame (a restarted encoder starts
        // with one; rate-limited so a congested link does not restart it continuously).
        if (!paramsUnsafe) {
          lastKeyRequest = now;
          requestSync(codec);
        } else if (now - started >= EncoderHealth.MIN_RESTART_KEY_MS) {
          return;
        }
      }
      if (now - lastCheck >= DISPLAY_CHECK_MS) {
        lastCheck = now;
        DisplayInfo n = Displays.get();
        if (!n.sameGeometry(info)) {
          AgentLog.i("display changed: " + n);
          return;
        }
      }
      if (!gotFrame && now - started > FIRST_FRAME_TIMEOUT_MS) {
        throw new IllegalStateException("encoder produced no frames");
      }
      int idx = codec.dequeueOutputBuffer(bi, 100_000);
      if (idx == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED) {
        outBufs = codec.getOutputBuffers();
        continue;
      }
      if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        if (config == null) {
          config = csd(codec.getOutputFormat());
          if (config != null) sendH264Config(config, info, w, h);
        }
        continue;
      }
      if (idx < 0) continue;
      try {
        ByteBuffer buf = Build.VERSION.SDK_INT >= 21 ? codec.getOutputBuffer(idx) : outBufs[idx];
        if (bi.size <= 0 || buf == null) continue;
        byte[] data = new byte[bi.size];
        buf.position(bi.offset);
        buf.limit(bi.offset + bi.size);
        buf.get(data);
        if ((bi.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
          config = data;
          sendH264Config(config, info, w, h);
          continue;
        }
        gotFrame = true;
        h264Produced = true;
        boolean key = (bi.flags & MediaCodec.BUFFER_FLAG_SYNC_FRAME) != 0;
        if (sink.congested()) {
          // Drop everything (key frames are the largest) until the frames in flight
          // are acknowledged, then resume with a fresh key frame. The bitrate is lowered
          // above only if the queueing persists, not for a short stall of the link.
          dropping = true;
        } else if (key) {
          dropping = false;
          if (config != null) {
            byte[] out = new byte[config.length + data.length];
            System.arraycopy(config, 0, out, 0, config.length);
            System.arraycopy(data, 0, out, config.length, data.length);
            sink.videoFrame(Frames.FLAG_KEY | Frames.FLAG_CONFIG, bi.presentationTimeUs, out, 0, out.length);
          } else {
            sink.videoFrame(Frames.FLAG_KEY, bi.presentationTimeUs, data, 0, data.length);
          }
        } else if (dropping) {
          // Deltas cannot be decoded until the requested key frame arrives.
        } else {
          sink.videoFrame(0, bi.presentationTimeUs, data, 0, data.length);
        }
      } finally {
        codec.releaseOutputBuffer(idx, false);
      }
    }
  }

  private void setBitrate(MediaCodec codec, int bitrate) {
    AgentLog.i("video bitrate " + (bitrate / 1000) + " kbps");
    try {
      Bundle b = new Bundle();
      b.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bitrate);
      paramsChangedAt = System.currentTimeMillis();
      codecBitrate = bitrate;
      codec.setParameters(b);
    } catch (Throwable t) {
      AgentLog.w("bitrate change failed: " + t);
    }
  }

  private void requestSync(MediaCodec codec) {
    try {
      Bundle b = new Bundle();
      b.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
      paramsChangedAt = System.currentTimeMillis();
      codec.setParameters(b);
    } catch (Throwable t) {
      AgentLog.w("sync frame request failed: " + t);
    }
  }

  private static byte[] csd(MediaFormat f) {
    try {
      ByteBuffer a = f.getByteBuffer("csd-0");
      ByteBuffer b = f.getByteBuffer("csd-1");
      if (a == null) return null;
      int len = a.remaining() + (b != null ? b.remaining() : 0);
      byte[] out = new byte[len];
      a.duplicate().get(out, 0, a.remaining());
      if (b != null) b.duplicate().get(out, a.remaining(), b.remaining());
      return out;
    } catch (Throwable t) {
      return null;
    }
  }

  private String sentConfig;

  /** Sends VIDEO_CONFIG unless the same one was already sent for this encoder run. */
  private void sendH264Config(byte[] config, DisplayInfo info, int w, int h) {
    String codecString = VideoUtil.codecString(config, 0, config.length);
    if (codecString == null) codecString = "avc1.42C01F";
    String json = configJson("h264", codecString, w, h, info, autoLevel());
    if (json.equals(sentConfig)) return;
    sentConfig = json;
    sink.videoConfig(json);
  }

  public static String configJson(
      String codec, String codecString, int w, int h, DisplayInfo info, String autoLevel) {
    try {
      JSONObject o = new JSONObject();
      o.put("codec", codec);
      if (codecString != null) o.put("codec_string", codecString);
      o.put("width", w);
      o.put("height", h);
      o.put("rotation", info.rotation);
      o.put("screen_width", info.width);
      o.put("screen_height", info.height);
      if (autoLevel != null) o.put("auto_quality", autoLevel);
      return o.toString();
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  // ---------------------------------------------------------------- JPEG

  private void runJpeg(DisplayInfo info) throws Exception {
    VideoSettings s = settings;
    int[] size = VideoUtil.fitSize(info.width, info.height, s.maxSize);
    int w = size[0];
    int h = size[1];
    ImageReader reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2);
    ScreenMirror display = null;
    JpegEncoder encoder = new JpegEncoder();
    try {
      display = ScreenMirror.create(reader.getSurface(), info, w, h);
      lastMirror = display.method;
      AgentLog.i("JPEG capture " + w + "x" + h + " of " + info + " via " + display.method);
      sink.videoConfig(configJson("jpeg", null, w, h, info, autoLevel()));
      byte[] last = null;
      long started = System.currentTimeMillis();
      long lastCheck = started;
      while (running && !restart) {
        long frameStart = System.currentTimeMillis();
        boolean lower = remoteCongestion;
        remoteCongestion = false;
        if (sink.slow(rate.bitrate()) || lower) rate.congestion(frameStart);
        autoTick(frameStart);
        long interval = rate.jpegIntervalMs(settings.fps);
        if (frameStart - lastCheck >= DISPLAY_CHECK_MS) {
          lastCheck = frameStart;
          DisplayInfo n = Displays.get();
          if (!n.sameGeometry(info)) {
            AgentLog.i("display changed: " + n);
            return;
          }
        }
        // While congested, leave frames in the reader; the latest one is sent once acknowledged.
        if (sink.congested()) {
          // Wait for acknowledgements; slow() lowers the bitrate if this persists.
        } else {
          rate.tick(frameStart);
          Image img = reader.acquireLatestImage();
          if (img != null) {
            long pts = img.getTimestamp() / 1000;
            try {
              last = encoder.encode(img, w, h, rate.jpegQuality());
            } finally {
              img.close();
            }
            keyframe = false;
            sink.videoFrame(Frames.FLAG_KEY, pts, last, 0, last.length);
          } else if (keyframe && last != null) {
            keyframe = false;
            sink.videoFrame(Frames.FLAG_KEY, System.nanoTime() / 1000, last, 0, last.length);
          } else if (last == null && frameStart - started > FIRST_FRAME_TIMEOUT_MS) {
            throw new IllegalStateException("no frames from virtual display");
          }
        }
        long spent = System.currentTimeMillis() - frameStart;
        if (spent < interval) sleep(interval - spent);
      }
    } finally {
      if (display != null) display.release();
      encoder.release();
      reader.close();
    }
  }

  /** Converts RGBA_8888 images to JPEG, handling row stride padding. */
  static final class JpegEncoder {
    private Bitmap bitmap;
    private final ByteArrayOutputStream out = new ByteArrayOutputStream(256 * 1024);

    byte[] encode(Image img, int w, int h, int quality) {
      Image.Plane plane = img.getPlanes()[0];
      ByteBuffer buf = plane.getBuffer();
      int pixelStride = plane.getPixelStride();
      int rowStride = plane.getRowStride();
      int bw = rowStride / pixelStride;
      if (bitmap == null || bitmap.getWidth() != bw || bitmap.getHeight() != h) {
        if (bitmap != null) bitmap.recycle();
        bitmap = Bitmap.createBitmap(bw, h, Bitmap.Config.ARGB_8888);
      }
      int needed = bw * h * 4;
      buf.rewind();
      if (buf.remaining() >= needed) {
        bitmap.copyPixelsFromBuffer(buf);
      } else {
        // The last row may be unpadded; copy into a full-size buffer.
        ByteBuffer padded = ByteBuffer.allocate(needed);
        padded.put(buf);
        padded.rewind();
        bitmap.copyPixelsFromBuffer(padded);
      }
      Bitmap src = bw == w ? bitmap : Bitmap.createBitmap(bitmap, 0, 0, w, h);
      out.reset();
      src.compress(Bitmap.CompressFormat.JPEG, quality, out);
      if (src != bitmap) src.recycle();
      return out.toByteArray();
    }

    void release() {
      if (bitmap != null) bitmap.recycle();
      bitmap = null;
    }
  }

  private static void sleep(long ms) {
    try {
      Thread.sleep(ms);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  /** Captures {@code durationMs} of H.264 into {@code sink} (self-test). */
  public void captureForSelfTest(long durationMs) {
    running = true;
    Thread t = new Thread(this, "andromote-video-selftest");
    t.start();
    sleep(durationMs);
    running = false;
    try {
      t.join(5000);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }
}
