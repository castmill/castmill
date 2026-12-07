package com.castmill.andromote.agent;

import com.castmill.andromote.common.Constants;

/** A player app the agent keeps alive. */
final class PlayerTarget {
  static final PlayerTarget CAPACITOR =
      new PlayerTarget(Constants.PLAYER_PACKAGE, Constants.PLAYER_ACTIVITY, false);
  static final PlayerTarget LEGACY =
      new PlayerTarget(Constants.LEGACY_PLAYER_PACKAGE, Constants.LEGACY_PLAYER_ACTIVITY, true);

  final String pkg;
  final String component;
  final boolean legacy;

  private PlayerTarget(String pkg, String component, boolean legacy) {
    this.pkg = pkg;
    this.component = component;
    this.legacy = legacy;
  }

  /** The Capacitor player wins when both are installed. */
  static PlayerTarget select(boolean capacitorInstalled, boolean legacyInstalled) {
    if (capacitorInstalled) return CAPACITOR;
    if (legacyInstalled) return LEGACY;
    return null;
  }

  /** am arguments that start the player like a launcher tap (also brings a running task forward). */
  String[] launchCommand(int sdkInt) {
    // FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_RESET_TASK_IF_NEEDED, as launchers use.
    if (sdkInt >= 17) {
      return new String[] {
        "am", "start", "--user", "0", "-a", "android.intent.action.MAIN",
        "-c", "android.intent.category.LAUNCHER", "-f", "0x10200000", "-n", component
      };
    }
    return new String[] {
      "am", "start", "-a", "android.intent.action.MAIN",
      "-c", "android.intent.category.LAUNCHER", "-f", "0x10200000", "-n", component
    };
  }
}
