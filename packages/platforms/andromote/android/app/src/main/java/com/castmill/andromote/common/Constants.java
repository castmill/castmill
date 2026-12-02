package com.castmill.andromote.common;

/** Names shared by the app process and the privileged agent. */
public final class Constants {
  private Constants() {}

  public static final String PACKAGE = "com.castmill.andromote";
  public static final String AGENT_MAIN = "com.castmill.andromote.agent.Main";
  public static final String AGENT_SOCKET = "castmill_andromote";
  public static final String AGENT_PROCESS_NAME = "castmill-andromote-agent";

  public static final String ACTION_SESSION_STATE = "com.castmill.andromote.SESSION_STATE";
  public static final String EXTRA_ACTIVE = "active";
  public static final String SESSION_RECEIVER = PACKAGE + "/.SessionStateReceiver";
  public static final String SERVICE_COMPONENT = PACKAGE + "/.AndromoteService";

  public static final String PLAYER_PACKAGE = "com.castmill.android.app";
  public static final String PLAYER_PREFS =
      "/data/data/com.castmill.android.app/shared_prefs/CapacitorStorage.xml";
  public static final String LEGACY_PLAYER_PREFS =
      "/data/data/com.optimalbits/shared_prefs/CASTMILL_preferences.xml";
  public static final String SSAID_FILE = "/data/system/users/0/settings_ssaid.xml";
  public static final String PROVISIONING_FILE = "/sdcard/castmill-andromote.json";

  /** State dir used when the agent runs as the adb shell user (cannot write app data). */
  public static final String SHELL_STATE_DIR = "/data/local/tmp/castmill-andromote";

  public static final String STATUS_FILE = "status.json";
  public static final String AGENT_LOG = "agent.log";
  public static final String AGENT_OUT = "agent.out";
  public static final long MAX_LOG_BYTES = 1024 * 1024;

  /** status.json is written every 10 s; older than this means the agent is stale. */
  public static final long STATUS_STALE_MS = 45_000;
}
