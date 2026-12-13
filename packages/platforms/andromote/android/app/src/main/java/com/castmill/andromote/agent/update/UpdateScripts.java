package com.castmill.andromote.agent.update;

import com.castmill.andromote.AgentLauncher;
import com.castmill.andromote.common.Constants;
import com.castmill.andromote.root.RootShell;

/**
 * Builds the update guard: a detached plain-shell script that installs the new APK, waits for the
 * new agent to confirm that it works ({@link #OK_FILE}) and otherwise rolls back to the previous
 * APK and restarts the agent from it. It deliberately does not depend on the new Java code. Pure,
 * unit tested.
 */
public final class UpdateScripts {
  private UpdateScripts() {}

  public static final String DIR = "update";
  public static final String RECORD_FILE = "update.json";
  public static final String NEW_APK = "new.apk";
  public static final String ROLLBACK_APK = "rollback.apk";
  public static final String GUARD_SCRIPT = "guard.sh";
  public static final String GUARD_STATE = "guard.state";
  public static final String GUARD_ERROR = "guard.error";
  public static final String GUARD_PID = "guard.pid";
  public static final String GUARD_LOG = "guard.log";
  public static final String OK_FILE = "ok";
  public static final String ROLLBACK_PATH = "rollback.path";
  public static final String ROLLBACK_LAUNCH = "launch-rollback.sh";
  /** Output of the guard's last pm call. */
  public static final String PM_OUT = "pm.out";

  /** How long the guard lets one {@code pm install} run before it kills it. */
  static final int INSTALL_SECONDS = 240;
  /** How long the guard lets {@code pm path} run. */
  static final int PM_PATH_SECONDS = 60;

  // guard.state values
  public static final String G_INSTALLING = "installing";
  public static final String G_INSTALL_FAILED = "install_failed";
  public static final String G_INSTALLED = "installed";
  public static final String G_OK = "ok";
  public static final String G_ROLLING_BACK = "rolling_back";
  public static final String G_ROLLED_BACK = "rolled_back";
  /** Reinstalling the old APK failed; the agent runs from the backup copy until the next update. */
  public static final String G_PINNED = "pinned";

  /** Where root stages APKs for the installer, which may not read app-private files (SELinux). */
  static final String STAGED_APK = "/data/local/tmp/castmill-andromote-update.apk";

  /**
   * The guard script, written to {@code <dir>/guard.sh}.
   *
   * @param dir the update directory ({@code <state>/update})
   * @param probationSeconds how long the new agent has to write {@link #OK_FILE}
   */
  public static String guardScript(String dir, int probationSeconds) {
    return guardScript(dir, probationSeconds, INSTALL_SECONDS, STAGED_APK, "/proc");
  }

  static String guardScript(
      String dir, int probationSeconds, int installSeconds, String stagedApk, String procDir) {
    String d = RootShell.quote(dir);
    String pkg = Constants.PACKAGE;
    StringBuilder sb = new StringBuilder();
    sb.append("#!/system/bin/sh\n");
    sb.append("trap '' HUP\n");
    sb.append("umask 077\n");
    sb.append("unset CLASSPATH\n");
    // Like launch.sh: leave the app's cgroups so that stopping or replacing the app (and the old
    // agent) does not take the guard with it.
    sb.append("for f in /acct/tasks /sys/fs/cgroup/cgroup.procs /dev/cpuset/tasks")
        .append(" /dev/stune/tasks /dev/cpuctl/tasks; do\n")
        .append("  [ -w \"$f\" ] && echo $$ 2>/dev/null > \"$f\"\n")
        .append("done\n");
    sb.append("D=").append(d).append('\n');
    sb.append("STAGE=").append(RootShell.quote(stagedApk)).append('\n');
    sb.append("echo $$ > \"$D/").append(GUARD_PID).append("\"\n");
    sb.append("log() { echo \"$(date) $*\" >> \"$D/").append(GUARD_LOG).append("\"; }\n");
    sb.append("say() { echo \"$1\" > \"$D/").append(GUARD_STATE).append(".tmp\" && mv \"$D/")
        .append(GUARD_STATE).append(".tmp\" \"$D/").append(GUARD_STATE).append("\"; log \"$1\"; }\n");
    // Runs pm with a deadline: a hung installer must not keep the guard from restoring an agent
    // (the agents are already stopped during a rollback). On timeout it kills pm and its direct
    // children (pm is a script running cmd on Android 7+), children first so they can be found.
    sb.append("pm_run() {\n")
        .append("  _t=$1; shift\n")
        .append("  pm \"$@\" > \"$D/").append(PM_OUT).append("\" 2>&1 </dev/null &\n")
        .append("  _c=$!\n")
        .append("  _w=0\n")
        .append("  while kill -0 $_c 2>/dev/null; do\n")
        .append("    if [ $_w -ge $_t ]; then\n")
        .append("      for _p in ").append(procDir).append("/[0-9]*; do\n")
        .append("        [ -r \"$_p/status\" ] || continue\n")
        .append("        while read _k _v; do\n")
        .append("          if [ \"$_k\" = PPid: ]; then\n")
        .append("            [ \"$_v\" = \"$_c\" ] && kill -9 \"${_p##*/}\" 2>/dev/null; break\n")
        .append("          fi\n")
        .append("        done < \"$_p/status\"\n")
        .append("      done\n")
        .append("      kill -9 $_c 2>/dev/null\n")
        .append("      wait $_c 2>/dev/null\n")
        .append("      echo \"pm $1 timed out after ${_t}s\" > \"$D/").append(PM_OUT).append("\"\n")
        .append("      return 124\n")
        .append("    fi\n")
        .append("    sleep 1\n")
        .append("    _w=$((_w+1))\n")
        .append("  done\n")
        .append("  wait $_c\n")
        .append("}\n");
    // pm reads the APK from a world-readable staged copy; old pm versions exit 0 on failure.
    sb.append("LAST=''\n");
    sb.append("inst() {\n")
        .append("  rm -f \"$STAGE\"\n")
        .append("  if ! cat \"$1\" > \"$STAGE\" || ! chmod 644 \"$STAGE\"; then\n")
        .append("    rm -f \"$STAGE\"; LAST='cannot stage the apk'; log \"$LAST\"; return 1\n")
        .append("  fi\n")
        .append("  pm_run ").append(installSeconds).append(" install $2 \"$STAGE\"\n")
        .append("  LAST=$(cat \"$D/").append(PM_OUT).append("\" 2>/dev/null)\n")
        .append("  rm -f \"$STAGE\"\n")
        .append("  log \"pm install $2: $LAST\"\n")
        .append("  case \"$LAST\" in *Success*) return 0 ;; esac\n")
        .append("  return 1\n")
        .append("}\n");
    sb.append("installed_path() {\n")
        .append("  p=''\n")
        .append("  pm_run ").append(PM_PATH_SECONDS).append(" path ").append(pkg).append('\n')
        .append("  for l in $(cat \"$D/").append(PM_OUT).append("\" 2>/dev/null); do\n")
        .append("    case \"$l\" in\n")
        .append("      package:*/base.apk) p=\"${l#package:}\"; break ;;\n")
        .append("      package:*) [ -z \"$p\" ] && p=\"${l#package:}\" ;;\n")
        .append("    esac\n")
        .append("  done\n")
        .append("  echo \"$p\"\n")
        .append("}\n");
    // Agents rename themselves; a starting one still shows its app_process command line.
    sb.append("kill_agents() {\n")
        .append("  for p in ").append(procDir).append("/[0-9]*; do\n")
        .append("    n=${p##*/}\n")
        .append("    [ \"$n\" = \"$$\" ] && continue\n")
        .append("    case \"$(cat \"$p/cmdline\" 2>/dev/null)\" in\n")
        .append("      ").append(Constants.AGENT_PROCESS_NAME).append("*|*").append(Constants.AGENT_MAIN)
        .append("*) kill -9 \"$n\" 2>/dev/null; log \"killed agent $n\" ;;\n")
        .append("    esac\n")
        .append("  done\n")
        .append("}\n");

    sb.append("say ").append(G_INSTALLING).append('\n');
    sb.append("if ! inst \"$D/").append(NEW_APK).append("\" -r; then\n")
        .append("  echo \"$LAST\" > \"$D/").append(GUARD_ERROR).append("\"\n")
        .append("  say ").append(G_INSTALL_FAILED).append('\n')
        .append("  exit 0\n")
        .append("fi\n");
    sb.append("say ").append(G_INSTALLED).append('\n');
    sb.append("i=0\n");
    sb.append("while [ $i -lt ").append(probationSeconds).append(" ]; do\n")
        .append("  if [ -f \"$D/").append(OK_FILE).append("\" ]; then say ").append(G_OK).append("; exit 0; fi\n")
        .append("  sleep 2\n")
        .append("  i=$((i+2))\n")
        .append("done\n");

    // Rollback. Downgrades (-d) are refused on Android 7+ user builds (unless the app is
    // debuggable); uninstalling with -k does not help there, as the package keeps its newer
    // version. Then the agent keeps running from the backup ("pinned") until a reboot.
    sb.append("say ").append(G_ROLLING_BACK).append('\n');
    sb.append("kill_agents\n");
    sb.append("r=").append(G_ROLLED_BACK).append('\n');
    sb.append("if ! inst \"$D/").append(ROLLBACK_APK).append("\" \"-r -d\"; then\n")
        .append("  r=").append(G_PINNED).append('\n')
        .append("  [ -n \"$(installed_path)\" ] || inst \"$D/").append(NEW_APK).append("\" -r\n")
        .append("fi\n");
    sb.append("p=''\n");
    sb.append("[ \"$r\" = ").append(G_ROLLED_BACK).append(" ] && p=$(installed_path)\n");
    sb.append("if [ -z \"$p\" ]; then p=\"$D/").append(ROLLBACK_APK).append("\"; r=").append(G_PINNED).append("; fi\n");
    sb.append("echo \"$p\" > \"$D/").append(ROLLBACK_PATH).append("\"\n");
    // The new app's service may have started its agent in the meantime.
    sb.append("kill_agents\n");
    sb.append("sh \"$D/").append(ROLLBACK_LAUNCH).append("\" </dev/null >/dev/null 2>&1 &\n");
    sb.append("say \"$r\"\n");
    return sb.toString();
  }

  /** The launch script the guard uses to restart the agent from the rolled-back APK. */
  public static String rollbackLaunchScript(AgentLauncher.Params params, String dir) {
    AgentLauncher.Params p = new AgentLauncher.Params();
    p.stateDir = params.stateDir;
    p.hardwareId = params.hardwareId;
    p.appUid = params.appUid;
    p.rootMode = params.rootMode;
    p.baseUrl = params.baseUrl;
    p.apkPathFile = dir + "/" + ROLLBACK_PATH;
    return AgentLauncher.launchScript(p);
  }

  /** Starts the guard detached; the agent may be killed while it runs. */
  public static String startGuardCommand(String dir) {
    return "sh " + RootShell.quote(dir + "/" + GUARD_SCRIPT) + " </dev/null >/dev/null 2>&1 &\n";
  }
}
