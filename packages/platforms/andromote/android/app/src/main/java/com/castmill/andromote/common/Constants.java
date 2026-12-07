package com.castmill.andromote.common;

/** Names shared by the app process and the privileged agent. */
public final class Constants {
  private Constants() {}

  public static final String PACKAGE = "com.castmill.andromote";
  public static final String AGENT_MAIN = "com.castmill.andromote.agent.Main";
  public static final String AGENT_SOCKET = "castmill_andromote";
  public static final String AGENT_PROCESS_NAME = "castmill-andromote-agent";
  /** Single-instance lock in the agent's state dir (only the agent and the app can reach it). */
  public static final String AGENT_LOCK = "agent.lock";
  public static final int SHELL_UID = 2000;

  /**
   * Whether a peer on the agent's abstract socket can be the agent. Any app can bind an abstract
   * name, so only root and shell (the agent's two run modes) are trusted.
   */
  public static boolean isAgentUid(int uid) {
    return uid == 0 || uid == SHELL_UID;
  }

  public static final String ACTION_SESSION_STATE = "com.castmill.andromote.SESSION_STATE";
  public static final String EXTRA_ACTIVE = "active";
  public static final String SESSION_RECEIVER = PACKAGE + "/.SessionStateReceiver";
  public static final String SERVICE_COMPONENT = PACKAGE + "/.AndromoteService";

  public static final String PLAYER_PACKAGE = "com.castmill.android.app";
  public static final String PLAYER_PREFS =
      "/data/data/com.castmill.android.app/shared_prefs/CapacitorStorage.xml";
  public static final String LEGACY_PLAYER_PREFS =
      "/data/data/com.optimalbits/shared_prefs/CASTMILL_preferences.xml";
  public static final String PLAYER_ACTIVITY = PLAYER_PACKAGE + "/.MainActivity";
  public static final String LEGACY_PLAYER_PACKAGE = "com.optimalbits";
  public static final String LEGACY_PLAYER_ACTIVITY = LEGACY_PLAYER_PACKAGE + "/.CastmillPlayer";
  /** Written by the Capacitor player when the user quits it (in its external files dir). */
  public static final String PLAYER_QUIT_MARKER = "castmill-user-quit.json";
  /** Created by the legacy player on quit (and while its Wi-Fi picker is open). */
  public static final String LEGACY_STOP_FLAG = "castmill/_castmill_stop.flag";
  /** Old standalone watchdog apps replaced by the agent's player keep-alive. */
  public static final String[] WATCHDOG_PACKAGES = {
    "com.optimalbits.watchdog", "com.castmill.android.watchdog", "com.castmill.android.app.watchdog"
  };
  public static final String KEEPALIVE_FILE = "keepalive.json";
  public static final String WATCHDOGS_FILE = "watchdogs.json";
  public static final String SSAID_FILE = "/data/system/users/0/settings_ssaid.xml";
  /** Only shell (adb) and root can write here; never use shared storage, which any app can write. */
  public static final String PROVISIONING_FILE = "/data/local/tmp/castmill-andromote.json";

  /** State dir used when the agent runs as the adb shell user (cannot write app data). */
  public static final String SHELL_STATE_DIR = "/data/local/tmp/castmill-andromote";

  public static final String STATUS_FILE = "status.json";
  public static final String AGENT_LOG = "agent.log";
  public static final String AGENT_OUT = "agent.out";
  public static final long MAX_LOG_BYTES = 1024 * 1024;

  /** status.json is written every 10 s; older than this means the agent is stale. */
  public static final long STATUS_STALE_MS = 45_000;
}
