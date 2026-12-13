package com.castmill.andromote.agent.update;

import com.castmill.andromote.common.Constants;
import org.json.JSONObject;

/** Pure decisions of the self-update (unit tested). */
public final class UpdateFlow {
  private UpdateFlow() {}

  public enum Action {
    /** Nothing to do. */
    NONE,
    /** The guard is still working; check again later. */
    WAIT,
    /** This agent is the new version: prove that it works. */
    PROBATION,
    /** The update ended; report {@link Decision#state}. */
    FINISH
  }

  public static final class Decision {
    public final Action action;
    public final String state;
    public final String error;

    Decision(Action action, String state, String error) {
      this.action = action;
      this.state = state;
      this.error = error;
    }

    static Decision of(Action action) {
      return new Decision(action, null, null);
    }

    static Decision finish(String state, String error) {
      return new Decision(Action.FINISH, state, error);
    }
  }

  /**
   * What an agent that has just started (or is waiting for the guard) does with an unfinished
   * update.
   *
   * @param versionCode this agent's version code
   * @param guardState contents of guard.state, or null
   * @param guardError contents of guard.error (pm output), or null
   * @param guardAlive whether the guard script is still running
   */
  public static Decision resume(
      UpdateRecord r, int versionCode, String guardState, String guardError, boolean guardAlive) {
    if (r == null || r.isFinal()) return Decision.of(Action.NONE);
    String g = guardState == null ? "" : guardState.trim();
    boolean rollback =
        UpdateScripts.G_ROLLING_BACK.equals(g)
            || UpdateScripts.G_ROLLED_BACK.equals(g)
            || UpdateScripts.G_PINNED.equals(g);
    if (r.installStarted() && r.versionCode > 0 && versionCode == r.versionCode) {
      if (!rollback) return Decision.of(Action.PROBATION);
      // The guard is replacing this agent.
      if (guardAlive) return Decision.of(Action.WAIT);
      return Decision.finish(UpdateRecord.FAILED, "rollback did not complete");
    }
    if (!r.installStarted()) return Decision.finish(UpdateRecord.FAILED, "interrupted");
    if (UpdateScripts.G_INSTALL_FAILED.equals(g)) {
      return Decision.finish(UpdateRecord.FAILED, installError(guardError));
    }
    if (UpdateScripts.G_ROLLED_BACK.equals(g)) return Decision.finish(UpdateRecord.ROLLED_BACK, null);
    if (UpdateScripts.G_PINNED.equals(g)) {
      return Decision.finish(UpdateRecord.ROLLED_BACK, "reinstall failed, running from a backup copy");
    }
    if (guardAlive) return Decision.of(Action.WAIT);
    if (UpdateScripts.G_OK.equals(g)) return Decision.finish(UpdateRecord.FAILED, "the new version is not running");
    return Decision.finish(UpdateRecord.FAILED, "interrupted");
  }

  /** A short reason from {@code pm install} output. */
  public static String installError(String output) {
    String o = output == null ? "" : output.trim();
    if (o.contains("INSTALL_FAILED_UPDATE_INCOMPATIBLE")
        || o.contains("INCONSISTENT_CERTIFICATES")
        || o.contains("INSTALL_FAILED_SHARED_USER_INCOMPATIBLE")) {
      return "install: signed with another key";
    }
    if (o.contains("INSTALL_FAILED_INSUFFICIENT_STORAGE")) return "install: not enough storage";
    if (o.contains("INSTALL_FAILED_OLDER_SDK")) return "install: android version too old";
    if (o.contains("INSTALL_FAILED_VERSION_DOWNGRADE")) return "install: version downgrade";
    int i = o.indexOf("Failure");
    if (i >= 0) o = o.substring(i);
    o = o.replace('\n', ' ');
    if (o.length() == 0) return "install failed";
    return "install: " + (o.length() > 160 ? o.substring(0, 160) : o);
  }

  /** Marker in front of the JSON line printed by {@code --preflight}. */
  public static final String PREFLIGHT_MARKER = "CM_PREFLIGHT ";

  /**
   * Checks the preflight output of the new APK; returns null when it passed or the reason it
   * did not.
   */
  public static String preflightError(int exitCode, String stdout, int expectedVersionCode) {
    JSONObject result = null;
    if (stdout != null) {
      for (String line : stdout.split("\n")) {
        int i = line.indexOf(PREFLIGHT_MARKER);
        if (i < 0) continue;
        try {
          result = new JSONObject(line.substring(i + PREFLIGHT_MARKER.length()).trim());
        } catch (Exception ignored) {
          result = null;
        }
      }
    }
    if (result == null) return "preflight: no result (exit " + exitCode + ")";
    if (!Constants.PACKAGE.equals(result.optString("package"))) return "preflight: not an Andromote apk";
    if (result.optInt("version_code", -1) != expectedVersionCode) {
      return "preflight: version does not match the manifest";
    }
    if (exitCode != 0 || !result.optBoolean("ok", false)) {
      String e = result.optString("error", "");
      return "preflight: " + (e.length() > 0 ? e : "failed (exit " + exitCode + ")");
    }
    return null;
  }
}
