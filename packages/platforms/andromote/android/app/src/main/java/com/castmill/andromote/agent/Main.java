package com.castmill.andromote.agent;

import android.os.Build;
import android.os.Looper;
import android.util.Base64;
import com.castmill.andromote.AgentLauncher;
import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.agent.net.ApiClient;
import com.castmill.andromote.agent.net.Backoff;
import com.castmill.andromote.agent.net.EnrollResult;
import com.castmill.andromote.agent.net.PollResult;
import com.castmill.andromote.agent.net.Urls;
import com.castmill.andromote.agent.sys.DisplayInfo;
import com.castmill.andromote.agent.sys.Displays;
import com.castmill.andromote.agent.update.Updater;
import com.castmill.andromote.agent.video.ScreenStreamer;
import com.castmill.andromote.common.Constants;
import com.castmill.andromote.root.ProcessRunner;
import java.io.File;
import java.security.SecureRandom;
import java.util.Map;
import org.json.JSONObject;

/**
 * Privileged agent entry point, started as root (or shell) with
 * {@code CLASSPATH=<apk> app_process /system/bin com.castmill.andromote.agent.Main ...}.
 */
public final class Main {
  static final String CONFIG_FILE = "config.json";
  static final String TOKEN_FILE = "token.json";
  static final String SECRET_FILE = "enrollment_secret";
  // Long-poll wait; the server caps it at 50 s (below common 60 s proxy idle timeouts).
  private static final int POLL_WAIT_S = 45;

  private final Args args;
  private final File stateDir;
  private final AgentState state = new AgentState();
  private final ApiClient api;
  private String secret;
  private String token;
  private final PollMetadata pollMetadata = new PollMetadata();
  private static volatile Boolean h264Available;
  private ApkWatcher apk;
  private int missingApkChecks;
  private Updater updater;
  /** The update_status sent with the current poll, if any. */
  private JSONObject sentUpdateStatus;

  private Main(Args args, File stateDir) {
    this.args = args;
    this.stateDir = stateDir;
    this.api = new ApiClient();
  }

  public static void main(String[] argv) {
    Args args = Args.parse(argv);
    if (args.selftestDir != null) {
      System.exit(SelfTest.run(args));
      return;
    }
    if (args.preflight && args.stateDir != null) {
      try {
        Looper.prepareMainLooper();
      } catch (Throwable ignored) {
        // already prepared
      }
      System.exit(Preflight.run(new File(args.stateDir)));
      return;
    }
    if (args.stateDir == null) {
      System.err.println("usage: --state-dir <dir> [--hardware-id id] [--app-uid uid] [--root-mode m] [--base-url url]");
      System.exit(2);
      return;
    }
    setProcessName();
    try {
      Looper.prepareMainLooper();
    } catch (Throwable ignored) {
      // already prepared
    }
    File dir = new File(args.stateDir);
    if (!dir.isDirectory() && !dir.mkdirs()) {
      System.err.println("cannot create state dir");
      System.exit(1);
      return;
    }
    AgentLog.init(dir, false);
    AgentLog.i("session detach: " + detachSession());
    Thread.setDefaultUncaughtExceptionHandler(
        new Thread.UncaughtExceptionHandler() {
          @Override
          public void uncaughtException(Thread t, Throwable e) {
            AgentLog.e("uncaught in " + t.getName(), e);
          }
        });
    try {
      new Main(args, dir).run();
    } catch (Throwable t) {
      AgentLog.e("agent crashed", t);
      System.exit(1);
    }
  }

  /**
   * Moves the agent into its own session so it does not share the launching shell's session.
   * A shell that started it with {@code &} usually already made it a process-group leader, in
   * which case setsid(2) would fail with EPERM and is skipped; with no controlling terminal and
   * SIGHUP ignored that is equally detached.
   */
  static String detachSession() {
    int pgrp = processGroup(readFile("/proc/self/stat"));
    if (pgrp > 0 && pgrp == android.os.Process.myPid()) return "process group leader (pgrp=" + pgrp + ")";
    String[][] candidates = {{"android.system.Os", null}, {"libcore.io.Libcore", "os"}};
    for (String[] c : candidates) {
      try {
        Class<?> cls = Class.forName(c[0]);
        Object target = c[1] == null ? null : cls.getField(c[1]).get(null);
        Class<?> owner = target == null ? cls : target.getClass();
        Object sid = owner.getMethod("setsid").invoke(target);
        return "sid=" + sid;
      } catch (java.lang.reflect.InvocationTargetException e) {
        return "failed: " + e.getCause();
      } catch (Throwable ignored) {
        // try the next implementation
      }
    }
    return "unsupported";
  }

  /** Process group id (field 5) from {@code /proc/<pid>/stat}, or -1. */
  static int processGroup(String stat) {
    if (stat == null) return -1;
    int end = stat.lastIndexOf(')');
    if (end < 0) return -1;
    String[] f = stat.substring(end + 1).trim().split("\\s+");
    try {
      return f.length > 2 ? Integer.parseInt(f[2]) : -1;
    } catch (NumberFormatException e) {
      return -1;
    }
  }

  private static String readFile(String path) {
    try {
      java.io.BufferedReader r = new java.io.BufferedReader(new java.io.FileReader(path));
      try {
        return r.readLine();
      } finally {
        r.close();
      }
    } catch (Throwable e) {
      return null;
    }
  }

  private static void setProcessName() {
    try {
      Class.forName("android.os.Process")
          .getMethod("setArgV0", String.class)
          .invoke(null, Constants.AGENT_PROCESS_NAME);
    } catch (Throwable ignored) {
      // cosmetic only
    }
  }

  private void run() {
    StatusServer status = StatusServer.bind(state, stateDir, args.appUid);
    if (status == null) {
      AgentLog.i("another agent is running, exiting");
      System.exit(0);
      return;
    }
    int uid = android.os.Process.myUid();
    state.rootMode = args.rootMode != null ? args.rootMode : (uid == 0 ? "su" : "shell");
    state.appVersion = appVersion();
    resolveIdentity();
    state.baseUrl = resolveBaseUrl();
    status.start();
    AgentLog.i("agent " + BuildConfig.AGENT_VERSION + " started: uid " + uid + ", sdk " + Build.VERSION.SDK_INT
        + ", root " + state.rootMode + ", id source " + state.idSource + ", server " + state.baseUrl);
    AppBridge.applyExemptions();
    if (args.appUid >= 0) AppBridge.startWatchdog();
    PlayerKeeper.start(state, stateDir);
    secret = loadOrCreateSecret();
    token = loadToken();
    if (token != null) state.enrollment = "active";
    apk = ApkWatcher.current();
    updater = new Updater(state, api, stateDir, updaterHost());
    updater.onStart();
    // Resolve the restart path's classes now: after an update they may no longer be loadable.
    AgentLauncher.startScript(launchParams(""), 0);
    loop();
  }

  // ---------------------------------------------------------------- identity & config

  private void resolveIdentity() {
    String appId = args.hardwareId;
    if (appId == null) {
      ProcessRunner.Result r =
          ProcessRunner.exec(new String[] {"settings", "get", "secure", "android_id"}, 10_000);
      String v = r.stdout.trim();
      if (r.ok() && v.length() > 0 && !"null".equals(v)) appId = v;
    }
    String ssaid = null;
    if (Build.VERSION.SDK_INT >= 26) {
      byte[] raw = FileModes.readBytes(new File(Constants.SSAID_FILE), 4 * 1024 * 1024);
      if (raw != null) {
        try {
          // Android 12+ stores the file as binary XML (ABX).
          String xml = AbxXml.isAbx(raw) ? AbxXml.toXml(raw) : new String(raw, "UTF-8");
          ssaid = PrefsXml.ssaidFor(xml, Constants.PLAYER_PACKAGE);
        } catch (Exception e) {
          AgentLog.w("cannot read " + Constants.SSAID_FILE + ": " + e);
        }
      }
    }
    Config.Identity id = Config.resolveHardwareId(appId, ssaid, Build.VERSION.SDK_INT);
    if (id == null) {
      state.lastError = "hardware id unavailable";
      state.hardwareId = null;
      state.idSource = "none";
    } else {
      state.hardwareId = id.hardwareId;
      state.idSource = id.source;
    }
  }

  static Map<String, String> playerPrefs() {
    String xml = FileModes.readText(new File(Constants.PLAYER_PREFS), 1024 * 1024);
    return PrefsXml.parseSharedPrefs(xml);
  }

  private static final String INSECURE_URL_ERROR = "http server url not allowed in release builds";

  private String resolveBaseUrl() {
    boolean allowHttp = BuildConfig.DEBUG;
    File cfg = new File(stateDir, CONFIG_FILE);
    File prov = new File(Constants.PROVISIONING_FILE);
    String provisioned = null;
    String rejected = null;
    String text = null;
    if (prov.exists()) {
      if (Config.isTrustedProvisioningFile(FileModes.lstat(prov))) {
        text = FileModes.readText(prov, 64 * 1024);
      } else {
        AgentLog.w("ignoring provisioning file: must be a regular file owned by root or shell, writable only by its owner");
      }
    }
    if (text != null) {
      String raw = null;
      try {
        raw = new JSONObject(text).optString("base_url", null);
      } catch (Throwable t) {
        AgentLog.w("invalid provisioning file");
      }
      provisioned = Urls.normalizeBase(raw, allowHttp);
      if (provisioned == null && raw != null) {
        AgentLog.w("ignoring provisioning base_url: " + urlProblem(raw));
        // An explicitly provisioned http server must stop enrollment, not fall back to another one.
        if (Urls.normalizeBase(raw, true) != null) rejected = raw;
      }
      if (provisioned != null) {
        JSONObject o = new JSONObject();
        try {
          o.put("base_url", provisioned);
        } catch (Exception ignored) {
          // cannot happen
        }
        if (FileModes.writePrivate(cfg, o.toString())) {
          if (!prov.delete()) AgentLog.w("cannot delete provisioning file");
        }
      }
    }
    if (rejected != null) {
      provisioned = rejected;
    } else if (provisioned == null) {
      String saved = FileModes.readText(cfg, 64 * 1024);
      if (saved != null) {
        try {
          provisioned = new JSONObject(saved).optString("base_url", null);
        } catch (Throwable ignored) {
          // ignore
        }
      }
    }
    String player = playerPrefs().get("BASE_URL");
    String url = Config.resolveBaseUrl(provisioned, player, args.baseUrl, BuildConfig.DEFAULT_BASE_URL, allowHttp);
    if (url == null && Config.resolveBaseUrl(provisioned, player, args.baseUrl, BuildConfig.DEFAULT_BASE_URL, true) != null) {
      state.lastError = INSECURE_URL_ERROR;
    }
    return url;
  }

  private static String urlProblem(String raw) {
    return Urls.normalizeBase(raw, true) != null ? INSECURE_URL_ERROR : "not an http(s) url";
  }

  private static String appVersion() {
    return BuildConfig.VERSION_NAME;
  }

  private String loadOrCreateSecret() {
    File f = new File(stateDir, SECRET_FILE);
    String s = FileModes.readText(f, 1024);
    if (s != null && s.trim().length() >= 32) return s.trim();
    byte[] b = new byte[32];
    new SecureRandom().nextBytes(b);
    s = Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    if (!FileModes.writePrivate(f, s)) AgentLog.w("cannot persist enrollment secret");
    return s;
  }

  private String loadToken() {
    String text = FileModes.readText(new File(stateDir, TOKEN_FILE), 64 * 1024);
    if (text == null) return null;
    try {
      JSONObject o = new JSONObject(text);
      // A token is only valid for the server and hardware id it was issued for.
      if (!o.optString("base_url").equals(state.baseUrl)) return null;
      if (!o.optString("hardware_id").equals(state.hardwareId)) return null;
      state.deviceId = o.optString("device_id", null);
      String t = o.optString("token", "");
      return t.length() > 0 ? t : null;
    } catch (Throwable t) {
      return null;
    }
  }

  private void saveToken(String t, String deviceId) {
    JSONObject o = new JSONObject();
    try {
      o.put("base_url", state.baseUrl);
      o.put("hardware_id", state.hardwareId);
      o.put("device_id", deviceId);
      o.put("token", t);
    } catch (Exception ignored) {
      // cannot happen
    }
    if (!FileModes.writePrivate(new File(stateDir, TOKEN_FILE), o.toString())) {
      AgentLog.w("cannot persist token");
    }
  }

  private void clearToken() {
    token = null;
    File f = new File(stateDir, TOKEN_FILE);
    if (f.exists() && !f.delete()) AgentLog.w("cannot delete token file");
  }

  // ---------------------------------------------------------------- main loop

  private void loop() {
    Backoff enrollBackoff = new Backoff(2_000, 60_000);
    Backoff pollBackoff = new Backoff(1_000, 60_000);
    while (true) {
      try {
        restartIfUpdated();
        updater.tick();
        if (state.baseUrl == null || state.hardwareId == null) {
          state.enrollment = "error";
          if (state.baseUrl == null && !INSECURE_URL_ERROR.equals(state.lastError)) state.lastError = "no server url";
          sleep(60_000);
          resolveIdentity();
          state.baseUrl = resolveBaseUrl();
          continue;
        }
        if (token == null) {
          EnrollResult r = enroll();
          state.enrollment = r.wire();
          if (r.status == EnrollResult.Status.ACTIVE) {
            enrollBackoff.reset();
            token = r.token;
            state.deviceId = r.deviceId;
            state.lastError = null;
            saveToken(r.token, r.deviceId);
            AgentLog.i("enrolled, device " + r.deviceId);
            continue;
          }
          state.online = false;
          if (r.status == EnrollResult.Status.ERROR) {
            state.lastError = "enroll: " + r.message;
          } else {
            enrollBackoff.reset();
            state.lastError = null;
            if (r.deviceId != null) state.deviceId = r.deviceId;
          }
          long delay = r.retryDelayMs(enrollBackoff);
          AgentLog.i("enroll " + r.wire() + ", retry in " + (delay / 1000) + " s");
          sleep(delay);
          continue;
        }
        PollResult p = api.poll(state.baseUrl, token, pollBody());
        if (p.kind != PollResult.Kind.IDLE && p.kind != PollResult.Kind.SESSION) {
          pollMetadata.reset();
        }
        if (p.kind == PollResult.Kind.UNAUTHORIZED) {
          AgentLog.i("token rejected, re-enrolling");
          state.online = false;
          state.enrollment = "reenrolling";
          clearToken();
          continue;
        }
        if (p.kind == PollResult.Kind.ERROR) {
          state.online = false;
          state.lastError = "poll: " + p.message;
          long d = pollBackoff.next();
          AgentLog.w("poll failed (" + p.message + "), retry in " + (d / 1000) + " s");
          sleep(d);
          continue;
        }
        pollBackoff.reset();
        updater.onPollOk(sentUpdateStatus);
        state.online = true;
        state.enrollment = "active";
        state.lastError = null;
        if (p.kind == PollResult.Kind.SESSION) {
          AgentLog.i("session " + p.session.id + " requested");
          RelaySession.Outcome o = new RelaySession(api, state, state.baseUrl, p.session).run();
          if (o == RelaySession.Outcome.DISCONNECTED) sleep(pollBackoff.next());
          else state.sessionId = null;
          continue;
        }
        state.sessionId = null;
        if (p.update != null) updater.offer(p.update);
        if (p.pollIntervalMs > 0) sleep(p.pollIntervalMs);
      } catch (Throwable t) {
        AgentLog.e("main loop", t);
        state.lastError = t.getClass().getSimpleName();
        sleep(enrollBackoff.next());
      }
    }
  }

  // ---------------------------------------------------------------- self update

  private AgentLauncher.Params launchParams(String apkPath) {
    AgentLauncher.Params p = new AgentLauncher.Params();
    p.apkPath = apkPath;
    p.stateDir = args.stateDir;
    p.hardwareId = args.hardwareId;
    p.appUid = args.appUid;
    p.rootMode = state.rootMode;
    p.baseUrl = args.baseUrl;
    return p;
  }

  /**
   * Restarts the agent from the new APK after an app update (called between polls, so never
   * during a remote session). Exits when the app has been uninstalled.
   */
  private synchronized void restartIfUpdated() {
    if (apk == null || !apk.changed()) return;
    ApkWatcher.Lookup l = ApkWatcher.installedPath(Constants.PACKAGE);
    if (!l.ran) return;
    if (l.path == null) {
      // Uninstall needs a clean "not listed" answer and our own APK gone, three times in a row.
      if (!l.missing || new java.io.File(apk.path()).exists()) {
        missingApkChecks = 0;
        return;
      }
      if (++missingApkChecks < 3) return;
      AgentLog.i("app uninstalled, agent exiting");
      PlayerKeeper.onUninstall();
      System.exit(0);
      return;
    }
    missingApkChecks = 0;
    if (!new java.io.File(l.path).isFile()) return;
    AgentLog.i("app updated, restarting agent from " + l.path);
    restartFrom(l.path);
  }

  /** Restarts from the installed APK after a self-update (see {@link Updater}). */
  private synchronized void restartFromInstalled() {
    ApkWatcher.Lookup l = ApkWatcher.installedPath(Constants.PACKAGE);
    if (l.path == null || !new java.io.File(l.path).isFile()) {
      AgentLog.w("update installed but the app was not found");
      return;
    }
    AgentLog.i("update installed, restarting agent from " + l.path);
    restartFrom(l.path);
  }

  private void restartFrom(String path) {
    String script = AgentLauncher.startScript(launchParams(path), android.os.Process.myPid());
    try {
      Runtime.getRuntime().exec(new String[] {"/system/bin/sh", "-c", script});
    } catch (Throwable t) {
      AgentLog.e("agent restart failed", t);
      apk = ApkWatcher.current();
      return;
    }
    // The script kills this process before starting the new agent; exit if it did not.
    sleep(10_000);
    System.exit(0);
  }

  private Updater.Host updaterHost() {
    return new Updater.Host() {
      @Override
      public AgentLauncher.Params launchParams() {
        return Main.this.launchParams("");
      }

      @Override
      public String currentApkPath() {
        return apk != null ? apk.path() : null;
      }

      @Override
      public void restartFromInstalled() {
        Main.this.restartFromInstalled();
      }

      @Override
      public boolean appRunning() {
        return args.appUid < 0 || AppBridge.serviceRunning();
      }
    };
  }

  private EnrollResult enroll() throws Exception {
    JSONObject b = new JSONObject();
    b.put("hardware_id", state.hardwareId);
    b.put("enrollment_secret", secret);
    PlayerCredentials pc = playerCredentials();
    if (pc != null && Config.sameServer(pc.server, state.baseUrl)) {
      b.put("device_id", pc.credentials.deviceId);
      b.put("device_token", pc.credentials.token);
    } else if (pc != null && !credentialsSkipLogged) {
      credentialsSkipLogged = true;
      AgentLog.w("player credentials are for another server; enrolling without them");
    }
    b.put("app_version", state.appVersion);
    b.put("android_version", Build.VERSION.RELEASE);
    b.put("sdk_int", Build.VERSION.SDK_INT);
    b.put("model", Build.MANUFACTURER + " " + Build.MODEL);
    b.put("root_mode", state.rootMode);
    return api.enroll(state.baseUrl, b);
  }

  private boolean credentialsSkipLogged;
  private static String legacyServer;

  /** The player's device credentials and the server they were issued by. */
  static final class PlayerCredentials {
    final Credentials credentials;
    final String server;

    PlayerCredentials(Credentials credentials, String server) {
      this.credentials = credentials;
      this.server = server;
    }
  }

  static PlayerCredentials playerCredentials() {
    Map<String, String> prefs = playerPrefs();
    Credentials c = Credentials.parse(prefs.get("credentials"));
    if (c != null) return new PlayerCredentials(c, prefs.get("BASE_URL"));
    String legacy = FileModes.readText(new File(Constants.LEGACY_PLAYER_PREFS), 1024 * 1024);
    c = Credentials.parse(PrefsXml.parseSharedPrefs(legacy).get("CREDENTIALS"));
    return c == null ? null : new PlayerCredentials(c, legacyPlayerServer());
  }

  /** The legacy wrapper's server comes from its APK's assets/config.json. */
  private static synchronized String legacyPlayerServer() {
    if (legacyServer != null) return legacyServer;
    ApkWatcher.Lookup l = ApkWatcher.installedPath(Constants.LEGACY_PLAYER_PACKAGE);
    if (l.path == null) return null;
    java.util.zip.ZipFile zip = null;
    try {
      zip = new java.util.zip.ZipFile(l.path);
      java.util.zip.ZipEntry e = zip.getEntry("assets/config.json");
      if (e == null || e.getSize() > 64 * 1024) return null;
      java.io.InputStream in = zip.getInputStream(e);
      java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
      byte[] buf = new byte[4096];
      int n;
      while ((n = in.read(buf)) > 0 && out.size() <= 64 * 1024) out.write(buf, 0, n);
      legacyServer = Config.legacyServerUrl(out.toString("UTF-8"));
    } catch (Throwable t) {
      AgentLog.w("cannot read legacy player config: " + t.getClass().getSimpleName());
    } finally {
      if (zip != null) {
        try {
          zip.close();
        } catch (Throwable ignored) {
          // ignore
        }
      }
    }
    return legacyServer;
  }

  private JSONObject pollBody() throws Exception {
    JSONObject b = new JSONObject();
    b.put("wait", updater.pollWait(POLL_WAIT_S));
    JSONObject m = new JSONObject();
    m.put("app_version", state.appVersion);
    m.put("agent_version", BuildConfig.AGENT_VERSION);
    m.put("root_mode", state.rootMode);
    m.put("id_source", state.idSource);
    m.put("capabilities", capabilities());
    JSONObject screen = screenJson();
    if (screen != null) m.put("screen", screen);
    JSONObject update = updater.status();
    if (update != null) m.put("update_status", update);
    boolean sent = pollMetadata.addTo(b, m, System.currentTimeMillis());
    sentUpdateStatus = sent ? update : null;
    return b;
  }

  static JSONObject capabilities() {
    JSONObject c = new JSONObject();
    try {
      if (h264Available == null) h264Available = ScreenStreamer.hasH264Encoder();
      c.put("h264", h264Available.booleanValue());
      c.put("jpeg", true);
      c.put("input", true);
      c.put("clipboard", true);
      c.put("files", true);
      c.put("auto_quality", true);
      c.put("self_update", true);
    } catch (Exception ignored) {
      // cannot happen
    }
    return c;
  }

  static JSONObject screenJson() {
    try {
      DisplayInfo d = Displays.get();
      JSONObject s = new JSONObject();
      s.put("width", d.width);
      s.put("height", d.height);
      s.put("rotation", d.rotation);
      s.put("density", d.density);
      return s;
    } catch (Throwable t) {
      return null;
    }
  }

  static void sleep(long ms) {
    try {
      Thread.sleep(ms);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }
}
