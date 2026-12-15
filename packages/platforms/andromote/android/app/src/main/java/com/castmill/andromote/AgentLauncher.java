package com.castmill.andromote;

import com.castmill.andromote.common.Constants;
import com.castmill.andromote.root.RootShell;

/** Builds the shell scripts used to start the privileged agent (pure, unit tested). */
public final class AgentLauncher {
  private AgentLauncher() {}

  public static final class Params {
    public String apkPath;
    public String stateDir;
    public String hardwareId;
    public int appUid;
    public String rootMode;
    public String baseUrl;
    /** When set, the APK path is read from this file at launch (used by the update guard). */
    public String apkPathFile;
  }

  /** The detached launch script written to {@code <state>/launch.sh}. */
  public static String launchScript(Params p) {
    StringBuilder sb = new StringBuilder();
    sb.append("#!/system/bin/sh\n");
    sb.append("trap '' HUP\n");
    // State files (secret, token, logs) are private; status.json is chmod'ed explicitly.
    sb.append("umask 077\n");
    // Leave the app's cgroups so that killing the app (process group) does not kill the agent.
    sb.append("for f in /acct/tasks /sys/fs/cgroup/cgroup.procs /dev/cpuset/tasks")
        .append(" /dev/stune/tasks /dev/cpuctl/tasks; do\n")
        .append("  [ -w \"$f\" ] && echo $$ 2>/dev/null > \"$f\"\n")
        .append("done\n");
    // Android 11+ isolates app data per mount namespace: su started from the app inherits a view
    // of /data/data that only contains Andromote. Re-run this script in init's namespace so the
    // agent can read the player's prefs and browse the whole filesystem. Skipped when nsenter is
    // missing (Android < 10) or not permitted.
    sb.append("if [ -z \"$CM_ANDROMOTE_NS\" ] && command -v nsenter >/dev/null 2>&1")
        .append(" && [ \"$(readlink /proc/1/ns/mnt)\" != \"$(readlink /proc/self/ns/mnt)\" ]")
        .append(" && nsenter -t 1 -m true 2>/dev/null; then\n")
        .append("  export CM_ANDROMOTE_NS=1\n")
        .append("  exec nsenter -t 1 -m /system/bin/sh \"$0\"\n")
        .append("fi\n");
    sb.append("cd /\n");
    if (p.apkPathFile != null) {
      sb.append("export CLASSPATH=\"$(cat ").append(RootShell.quote(p.apkPathFile)).append(")\"\n");
    } else {
      sb.append("export CLASSPATH=").append(RootShell.quote(p.apkPath)).append('\n');
    }
    sb.append("exec app_process /system/bin ").append(Constants.AGENT_MAIN);
    sb.append(" --hardware-id ").append(RootShell.quote(p.hardwareId == null ? "" : p.hardwareId));
    sb.append(" --state-dir ").append(RootShell.quote(p.stateDir));
    sb.append(" --app-uid ").append(p.appUid);
    sb.append(" --root-mode ").append(RootShell.quote(p.rootMode));
    if (p.baseUrl != null && p.baseUrl.length() > 0) {
      sb.append(" --base-url ").append(RootShell.quote(p.baseUrl));
    }
    sb.append(" >> ")
        .append(RootShell.quote(p.stateDir + "/" + Constants.AGENT_OUT))
        .append(" 2>&1\n");
    return sb.toString();
  }

  /**
   * Script sent to the privileged shell: writes the launch script, kills a stale agent (only if
   * the pid really is an Andromote agent) and starts the new one in the background so the shell
   * returns immediately.
   */
  public static String startScript(Params p, int stalePid) {
    String dir = RootShell.quote(p.stateDir);
    String script = RootShell.quote(p.stateDir + "/launch.sh");
    StringBuilder sb = new StringBuilder();
    sb.append("trap '' HUP\n");
    sb.append("mkdir -p ").append(dir).append(" 2>/dev/null\n");
    sb.append("cat > ").append(script).append(" <<'CM_ANDROMOTE_EOF'\n");
    sb.append(launchScript(p));
    sb.append("CM_ANDROMOTE_EOF\n");
    sb.append("chmod 0700 ").append(script).append('\n');
    if (stalePid > 1) {
      sb.append("case \"$(cat /proc/").append(stalePid).append("/cmdline 2>/dev/null)\" in\n")
          .append("  *andromote*) kill -9 ").append(stalePid).append(" 2>/dev/null ;;\n")
          .append("esac\n");
    }
    sb.append("sh ").append(script).append(" </dev/null >/dev/null 2>&1 &\n");
    return sb.toString();
  }

  /** One-time power/overlay exemptions (API 23+). */
  public static String exemptionsScript() {
    return "dumpsys deviceidle whitelist +" + Constants.PACKAGE + "\n"
        + "appops set " + Constants.PACKAGE + " SYSTEM_ALERT_WINDOW allow\n";
  }
}
