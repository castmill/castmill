package com.castmill.andromote.agent;

import com.castmill.andromote.AgentLauncher;
import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.agent.net.ApiClient;
import com.castmill.andromote.agent.net.Urls;
import com.castmill.andromote.agent.sys.Displays;
import com.castmill.andromote.agent.update.UpdateFlow;
import java.io.File;
import org.json.JSONObject;

/**
 * {@code Main --preflight --state-dir <dir>}: run by the installed agent from a downloaded update
 * before installing it. Proves that the new code starts on this device, can read the state, use
 * the hidden APIs it needs and reach the server with the current token, without changing
 * anything. Prints one {@code CM_PREFLIGHT <json>} line and exits 0 when it passed.
 *
 * <p>Every future version must keep supporting this mode and its output.
 */
final class Preflight {
  private Preflight() {}

  static int run(File stateDir) {
    JSONObject r = new JSONObject();
    boolean ok = false;
    try {
      r.put("package", BuildConfig.APPLICATION_ID);
      r.put("version_code", BuildConfig.VERSION_CODE);
      r.put("version", BuildConfig.VERSION_NAME);
      r.put("agent_version", BuildConfig.AGENT_VERSION);
      r.put("sdk_int", android.os.Build.VERSION.SDK_INT);
      String error = check(stateDir, r);
      ok = error == null;
      r.put("ok", ok);
      if (error != null) r.put("error", error);
    } catch (Throwable t) {
      try {
        r.put("ok", false);
        r.put("error", t.getClass().getSimpleName() + ": " + t.getMessage());
      } catch (Exception ignored) {
        // cannot happen
      }
      ok = false;
    }
    System.out.println(UpdateFlow.PREFLIGHT_MARKER + r);
    System.out.flush();
    return ok ? 0 : 1;
  }

  private static String check(File stateDir, JSONObject r) throws Exception {
    String text = FileModes.readText(new File(stateDir, Main.TOKEN_FILE), 64 * 1024);
    if (text == null) return "no token";
    JSONObject t = new JSONObject(text);
    String base = Urls.normalizeBase(t.optString("base_url", null), BuildConfig.DEBUG);
    String token = t.optString("token", "");
    if (base == null || token.length() == 0) return "no server url or token";
    // The classes a running agent cannot do without.
    Displays.get();
    r.put("capabilities", Main.capabilities());
    AgentLauncher.Params p = new AgentLauncher.Params();
    p.apkPath = "/preflight.apk";
    p.stateDir = stateDir.getAbsolutePath();
    p.rootMode = "su";
    AgentLauncher.startScript(p, 0);
    int code = new ApiClient().ping(base, token);
    r.put("ping", code);
    return code == 200 ? null : "server ping returned " + code;
  }
}
