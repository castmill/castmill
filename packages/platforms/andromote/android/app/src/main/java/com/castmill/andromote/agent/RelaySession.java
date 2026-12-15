package com.castmill.andromote.agent;

import android.os.Build;
import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.agent.files.FileService;
import com.castmill.andromote.agent.input.InputController;
import com.castmill.andromote.agent.net.ApiClient;
import com.castmill.andromote.agent.net.Frames;
import com.castmill.andromote.agent.net.PollResult;
import com.castmill.andromote.agent.net.Urls;
import com.castmill.andromote.agent.sys.ClipboardCompat;
import com.castmill.andromote.agent.sys.DisplayInfo;
import com.castmill.andromote.agent.sys.Displays;
import com.castmill.andromote.agent.video.FlowWindow;
import com.castmill.andromote.agent.video.FrameSink;
import com.castmill.andromote.agent.video.ScreenStreamer;
import com.castmill.andromote.agent.video.VideoSettings;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;
import org.json.JSONObject;

/** One relay WebSocket connection for a session (device role). */
public final class RelaySession implements FrameSink, FileService.Sink, InputController.DisplaySource {
  // Video is paced end to end by viewer acknowledgements (FlowWindow). This also caps OkHttp's
  // queue, which file transfers share: beyond it video is dropped.
  static final long CONGESTED_BYTES = 128L * 1024;
  private static final long CLIPBOARD_POLL_MS = 1000;
  private static final long BADGE_REFRESH_MS = 30_000;

  /** How the connection ended. */
  public enum Outcome {
    /** The relay ended the session (or replaced us): go back to polling. */
    ENDED,
    /** Network failure: poll again (an active session is returned with a fresh token). */
    DISCONNECTED
  }

  private final ApiClient api;
  private final AgentState state;
  private final String baseUrl;
  private final PollResult.SessionInfo session;
  private final ClipboardCompat clipboard = new ClipboardCompat();
  private final InputController input;
  private final ExecutorService control = Executors.newSingleThreadExecutor();
  private final CountDownLatch done = new CountDownLatch(1);
  private final FileService files = new FileService(this);
  private final FlowWindow window = new FlowWindow();
  private volatile WebSocket ws;
  private volatile ScreenStreamer streamer;
  private volatile boolean ended;
  private volatile boolean viewer;
  private volatile String lastClipboard;
  private volatile boolean opened;

  public RelaySession(ApiClient api, AgentState state, String baseUrl, PollResult.SessionInfo session) {
    this.api = api;
    this.state = state;
    this.baseUrl = baseUrl;
    this.session = session;
    this.input = new InputController(this, clipboard);
  }

  @Override
  public DisplayInfo display() {
    ScreenStreamer s = streamer;
    DisplayInfo d = s != null ? s.display() : null;
    if (d != null) return d;
    try {
      return Displays.get();
    } catch (Exception e) {
      return null;
    }
  }

  /** Blocks until the connection closes. */
  public Outcome run() {
    String url = Urls.relayUrl(baseUrl, session.relayPath, session.token);
    VideoSettings settings =
        new VideoSettings(session.codec, session.maxSize, session.bitrate, session.fps);
    streamer = new ScreenStreamer(this, settings);
    state.sessionId = session.id;
    ws = api.openRelay(url, new Listener());
    Thread side = new Thread(new SideLoop(), "andromote-session-side");
    side.setDaemon(true);
    side.start();
    try {
      done.await();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    shutdown();
    side.interrupt();
    AgentLog.i("session " + session.id + " closed (" + (ended ? "ended" : "disconnected") + ")");
    return ended ? Outcome.ENDED : Outcome.DISCONNECTED;
  }

  private void shutdown() {
    ScreenStreamer s = streamer;
    if (s != null) s.stop();
    files.cancelAll();
    clipboard.close();
    control.shutdownNow();
    try {
      control.awaitTermination(2, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    if (viewer) AppBridge.broadcastSessionState(false);
    viewer = false;
    state.viewerConnected = false;
    if (ended) state.sessionId = null;
    WebSocket w = ws;
    if (w != null) w.cancel();
  }

  private void finish() {
    done.countDown();
  }

  // ---------------------------------------------------------------- listener

  private final class Listener extends WebSocketListener {
    @Override
    public void onOpen(WebSocket webSocket, Response response) {
      opened = true;
      AgentLog.i("relay connected, session " + session.id);
      sendEvent(hello());
      streamer.start();
    }

    @Override
    public void onMessage(WebSocket webSocket, ByteString bytes) {
      final byte[] frame = bytes.toByteArray();
      int type = Frames.type(frame);
      if (type == Frames.SYSTEM) {
        onSystem(Frames.text(frame));
      } else if (type == Frames.CONTROL) {
        final String text = Frames.text(frame);
        // Acknowledgements are handled here, not behind slow file/input work.
        if (onAck(text)) return;
        submit(
            new Runnable() {
              @Override
              public void run() {
                onControl(text);
              }
            });
      } else if (type == Frames.FILE_DATA) {
        submit(
            new Runnable() {
              @Override
              public void run() {
                files.onFileData(frame);
              }
            });
      }
    }

    @Override
    public void onMessage(WebSocket webSocket, String text) {
      // text frames are ignored by protocol
    }

    @Override
    public void onClosing(WebSocket webSocket, int code, String reason) {
      webSocket.close(1000, null);
      finish();
    }

    @Override
    public void onClosed(WebSocket webSocket, int code, String reason) {
      finish();
    }

    @Override
    public void onFailure(WebSocket webSocket, Throwable t, Response response) {
      int code = response != null ? response.code() : 0;
      state.lastError = "relay: " + t.getClass().getSimpleName() + (code > 0 ? " http " + code : "");
      AgentLog.w("relay failure: " + t.getClass().getSimpleName() + (code > 0 ? " http " + code : ""));
      // 401/403/404 on upgrade means the token/session is no longer valid.
      if (code == 401 || code == 403 || code == 404 || code == 410) ended = true;
      finish();
    }
  }

  private void submit(Runnable r) {
    try {
      control.execute(r);
    } catch (Throwable ignored) {
      // shutting down
    }
  }

  // ---------------------------------------------------------------- SYSTEM

  void onSystem(String text) {
    try {
      JSONObject m = new JSONObject(text);
      String t = m.optString("t");
      if ("peer".equals(t) && "viewer".equals(m.optString("role"))) {
        setViewer("connected".equals(m.optString("state")));
      } else if ("ended".equals(t) || "replaced".equals(t)) {
        AgentLog.i("relay: " + t + " " + m.optString("reason", ""));
        ended = true;
        WebSocket w = ws;
        if (w != null) w.close(1000, null);
        finish();
      }
    } catch (Throwable e) {
      AgentLog.w("bad SYSTEM frame");
    }
  }

  /** Handles a video acknowledgement ({@code {"t":"ack","pts":N}}); false for other messages. */
  boolean onAck(String text) {
    if (text.indexOf("\"ack\"") < 0) return false;
    try {
      JSONObject m = new JSONObject(text);
      if (!"ack".equals(m.optString("t"))) return false;
      if (m.has("pts")) window.onAck(m.getLong("pts"), now());
    } catch (Throwable e) {
      // malformed: ignore
    }
    return true;
  }

  private static long now() {
    return android.os.SystemClock.elapsedRealtime();
  }

  private void setViewer(boolean connected) {
    if (viewer == connected) return;
    viewer = connected;
    // Frames in flight to the previous viewer will never be acknowledged.
    window.reset();
    state.viewerConnected = connected;
    AppBridge.broadcastSessionState(connected);
    if (connected) {
      lastClipboard = readClipboard();
      ScreenStreamer s = streamer;
      if (s != null) s.requestKeyframe();
    }
  }

  // ---------------------------------------------------------------- CONTROL

  void onControl(String text) {
    JSONObject m;
    try {
      m = new JSONObject(text);
    } catch (Throwable e) {
      return;
    }
    String t = m.optString("t");
    if (!viewer) setViewer(true); // a CONTROL frame implies a connected viewer
    try {
      if ("touch".equals(t)) {
        input.touch(m.optString("action"), m.optInt("id", 0), m.optDouble("x", 0), m.optDouble("y", 0));
      } else if ("scroll".equals(t)) {
        input.scroll(m.optDouble("x", 0.5), m.optDouble("y", 0.5), (float) m.optDouble("dx", 0),
            (float) m.optDouble("dy", 0));
      } else if ("key".equals(t)) {
        int action = "up".equals(m.optString("action")) ? 1 : 0;
        input.key(action, m.optInt("code", 0), m.optInt("meta", 0));
      } else if ("text".equals(t)) {
        input.text(m.optString("text", ""));
      } else if ("nav".equals(t)) {
        if (!input.nav(m.optString("action"))) error("input_failed", "nav action failed");
      } else if ("clipboard_set".equals(t)) {
        String value = m.optString("text", "");
        clipboard.setText(value);
        lastClipboard = value;
      } else if ("clipboard_get".equals(t)) {
        String value = readClipboard();
        lastClipboard = value;
        sendClipboard(value);
      } else if ("video".equals(t)) {
        ScreenStreamer s = streamer;
        if (s != null) s.update(s.settings().merge(m));
      } else if ("keyframe".equals(t)) {
        ScreenStreamer s = streamer;
        if (s != null) s.requestKeyframe();
      } else if ("congestion".equals(t)) {
        ScreenStreamer s = streamer;
        if (s != null) s.congestion();
      } else if ("ping".equals(t)) {
        JSONObject p = new JSONObject();
        p.put("t", "pong");
        p.put("ts", m.opt("ts") != null ? m.opt("ts") : JSONObject.NULL);
        sendEvent(p);
      } else if (t.startsWith("fs_")) {
        files.handle(m);
      }
    } catch (Throwable e) {
      String code = t.startsWith("clipboard") ? "clipboard_failed" : "input_failed";
      AgentLog.w(t + " failed: " + e.getClass().getSimpleName());
      error(code, e.getClass().getSimpleName());
    }
  }

  private String readClipboard() {
    try {
      return clipboard.getText();
    } catch (Throwable e) {
      return null;
    }
  }

  private void sendClipboard(String value) throws Exception {
    JSONObject c = new JSONObject();
    c.put("t", "clipboard");
    c.put("text", value != null ? value : "");
    sendEvent(c);
  }

  /** Clipboard polling and periodic badge refresh. */
  private final class SideLoop implements Runnable {
    @Override
    public void run() {
      long lastBadge = System.currentTimeMillis();
      boolean clipboardBroken = false;
      while (done.getCount() > 0) {
        try {
          Thread.sleep(CLIPBOARD_POLL_MS);
        } catch (InterruptedException e) {
          return;
        }
        if (!viewer || !opened) continue;
        if (!clipboardBroken) {
          try {
            final String now = clipboard.getText();
            if (now != null && !now.equals(lastClipboard)) {
              lastClipboard = now;
              submit(
                  new Runnable() {
                    @Override
                    public void run() {
                      try {
                        sendClipboard(now);
                      } catch (Exception ignored) {
                        // JSON cannot fail
                      }
                    }
                  });
            }
          } catch (Throwable e) {
            clipboardBroken = true;
            AgentLog.w("clipboard polling disabled: " + e.getClass().getSimpleName());
          }
        }
        long t = System.currentTimeMillis();
        if (t - lastBadge > BADGE_REFRESH_MS) {
          lastBadge = t;
          AppBridge.broadcastSessionState(true);
        }
      }
    }
  }

  // ---------------------------------------------------------------- output

  private JSONObject hello() {
    JSONObject h = new JSONObject();
    try {
      h.put("t", "hello");
      h.put("agent_version", BuildConfig.AGENT_VERSION);
      h.put("sdk_int", Build.VERSION.SDK_INT);
      h.put("android_version", Build.VERSION.RELEASE);
      h.put("model", Build.MANUFACTURER + " " + Build.MODEL);
      h.put("root_mode", state.rootMode);
      h.put("uid", android.os.Process.myUid());
      h.put("screen", Main.screenJson());
      h.put("capabilities", Main.capabilities());
    } catch (Exception ignored) {
      // cannot happen
    }
    return h;
  }

  void sendEvent(JSONObject event) {
    WebSocket w = ws;
    if (w != null) w.send(ByteString.of(Frames.json(Frames.EVENT, event.toString())));
  }

  @Override
  public void event(JSONObject event) {
    sendEvent(event);
  }

  @Override
  public boolean binary(byte[] frame) {
    WebSocket w = ws;
    return w != null && done.getCount() > 0 && w.send(ByteString.of(frame));
  }

  @Override
  public long queuedBytes() {
    WebSocket w = ws;
    return w != null ? w.queueSize() : 0;
  }

  @Override
  public void videoConfig(String json) {
    binary(Frames.json(Frames.VIDEO_CONFIG, json));
  }

  @Override
  public void videoFrame(int flags, long ptsUs, byte[] data, int offset, int length) {
    if (binary(Frames.videoFrame(flags, ptsUs, data, offset, length))) {
      window.onSent(ptsUs, length + 10, now());
    }
  }

  @Override
  public boolean congested() {
    return !window.canSend(now()) || queuedBytes() > CONGESTED_BYTES;
  }

  @Override
  public boolean slow(int bitrate) {
    return window.slow(now(), bitrate);
  }

  @Override
  public void error(String code, String message) {
    try {
      JSONObject e = new JSONObject();
      e.put("t", "error");
      e.put("code", code);
      e.put("message", message != null ? message : "");
      sendEvent(e);
    } catch (Exception ignored) {
      // cannot happen
    }
  }
}
