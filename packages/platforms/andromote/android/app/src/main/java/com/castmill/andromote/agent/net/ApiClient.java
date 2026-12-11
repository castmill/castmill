package com.castmill.andromote.agent.net;

import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.agent.AgentLog;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import okhttp3.ConnectionSpec;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONObject;

/** HTTP client for the device-side Andromote endpoints. */
public final class ApiClient {
  private static final MediaType JSON = MediaType.parse("application/json; charset=utf-8");

  // Linux doubles it; ~64 KiB drains in 16 s even at 32 kbps, so pings are not starved.
  static final int WS_SEND_BUFFER = 32 * 1024;

  private final OkHttpClient http;
  private final OkHttpClient ws;

  public ApiClient() {
    OkHttpClient.Builder b =
        new OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            // Long polls wait up to 45 s on the server.
            .readTimeout(75, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            // Release builds require HTTPS, so never follow a redirect to http://.
            .followSslRedirects(BuildConfig.DEBUG)
            .connectionSpecs(
                Arrays.asList(ConnectionSpec.MODERN_TLS, ConnectionSpec.COMPATIBLE_TLS, ConnectionSpec.CLEARTEXT));
    try {
      Tls.Setup tls = Tls.create();
      b.sslSocketFactory(tls.socketFactory, tls.trustManager);
    } catch (Throwable t) {
      AgentLog.e("TLS setup failed, using platform defaults", t);
    }
    http = b.build();
    // A pong must arrive before the next ping; 30 s leaves room for a slow uplink. A small
    // kernel send buffer keeps the backlog in OkHttp's queue, where congestion is measured.
    ws =
        http.newBuilder()
            .readTimeout(0, TimeUnit.SECONDS)
            .pingInterval(30, TimeUnit.SECONDS)
            .socketFactory(new SendBufferSocketFactory(WS_SEND_BUFFER))
            .build();
  }

  public EnrollResult enroll(String baseUrl, JSONObject body) {
    try {
      Request req =
          new Request.Builder()
              .url(baseUrl + "/andromote/enroll")
              .post(RequestBody.create(JSON, body.toString()))
              .build();
      Response res = http.newCall(req).execute();
      try {
        return EnrollResult.fromResponse(res.code(), bodyOf(res));
      } finally {
        res.close();
      }
    } catch (Throwable t) {
      return EnrollResult.error(t.getClass().getSimpleName() + ": " + t.getMessage());
    }
  }

  public PollResult poll(String baseUrl, String token, JSONObject body) {
    try {
      Request req =
          new Request.Builder()
              .url(baseUrl + "/andromote/poll")
              .header("Authorization", "Bearer " + token)
              .post(RequestBody.create(JSON, body.toString()))
              .build();
      Response res = http.newCall(req).execute();
      try {
        return PollResult.fromResponse(res.code(), bodyOf(res));
      } finally {
        res.close();
      }
    } catch (Throwable t) {
      return PollResult.error(t.getClass().getSimpleName() + ": " + t.getMessage());
    }
  }

  /** {@code GET /andromote/ping}: the HTTP status, or -1 when the server was not reached. */
  public int ping(String baseUrl, String token) {
    try {
      Request req =
          new Request.Builder()
              .url(baseUrl + "/andromote/ping")
              .header("Authorization", "Bearer " + token)
              .get()
              .build();
      Response res = http.newCall(req).execute();
      try {
        return res.code();
      } finally {
        res.close();
      }
    } catch (Throwable t) {
      AgentLog.w("ping failed: " + t.getClass().getSimpleName() + ": " + t.getMessage());
      return -1;
    }
  }

  /**
   * Downloads a small text file (at most {@code max} bytes); the whole request, including the body,
   * must finish within {@code timeoutMs}.
   */
  public String fetchText(String url, int max, long timeoutMs) throws IOException {
    Response res = timedCall(url, timeoutMs).execute();
    try {
      if (res.code() != 200) throw new IOException("http " + res.code());
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      copy(res.body(), out, max, null);
      return out.toString("UTF-8");
    } finally {
      res.close();
    }
  }

  /**
   * Downloads {@code url} to {@code dest} (at most {@code max} bytes) within {@code timeoutMs}
   * (the whole request, including the body); returns its sha256 (hex).
   */
  public String download(String url, File dest, long max, long timeoutMs) throws IOException {
    Response res = timedCall(url, timeoutMs).execute();
    try {
      if (res.code() != 200) throw new IOException("http " + res.code());
      ResponseBody body = res.body();
      if (body != null && body.contentLength() > max) throw new IOException("too large");
      MessageDigest sha;
      try {
        sha = MessageDigest.getInstance("SHA-256");
      } catch (Exception e) {
        throw new IOException("sha-256 unavailable");
      }
      OutputStream out = new FileOutputStream(dest);
      try {
        copy(body, out, max, sha);
        out.flush();
      } finally {
        out.close();
      }
      StringBuilder hex = new StringBuilder();
      for (byte b : sha.digest()) hex.append(String.format(Locale.US, "%02x", b & 0xff));
      return hex.toString();
    } finally {
      res.close();
    }
  }

  private okhttp3.Call timedCall(String url, long timeoutMs) throws IOException {
    if (timeoutMs <= 0) throw new IOException("timed out");
    okhttp3.Call call = http.newCall(new Request.Builder().url(url).get().build());
    // Covers connecting and reading the whole body: a slow but steady download cannot outlast it.
    call.timeout().timeout(timeoutMs, TimeUnit.MILLISECONDS);
    return call;
  }

  private static void copy(ResponseBody body, OutputStream out, long max, MessageDigest sha)
      throws IOException {
    if (body == null) throw new IOException("empty response");
    InputStream in = body.byteStream();
    byte[] buf = new byte[16 * 1024];
    long total = 0;
    int n;
    while ((n = in.read(buf)) > 0) {
      total += n;
      if (total > max) throw new IOException("too large");
      if (sha != null) sha.update(buf, 0, n);
      out.write(buf, 0, n);
    }
  }

  public WebSocket openRelay(String url, WebSocketListener listener) {
    return ws.newWebSocket(new Request.Builder().url(url).build(), listener);
  }

  private static String bodyOf(Response res) throws java.io.IOException {
    ResponseBody b = res.body();
    return b != null ? b.string() : "";
  }
}
