package com.castmill.andromote.agent.net;

import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.agent.AgentLog;
import java.util.Arrays;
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

  public WebSocket openRelay(String url, WebSocketListener listener) {
    return ws.newWebSocket(new Request.Builder().url(url).build(), listener);
  }

  private static String bodyOf(Response res) throws java.io.IOException {
    ResponseBody b = res.body();
    return b != null ? b.string() : "";
  }
}
