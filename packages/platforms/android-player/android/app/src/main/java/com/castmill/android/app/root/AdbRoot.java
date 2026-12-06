package com.castmill.android.app.root;

import android.util.Log;

import java.util.Arrays;

public class AdbRoot {

  private static final String TAG = "AdbRoot";

  private static boolean connectAdb() {
    Log.d(TAG, "connectAdb");

    String result = RootUtils.exec("adb connect localhost");
    boolean success = result != null && result.contains("connected");

    Log.e(TAG, "connectAdb result: "+success);
    return success;
  }

  private static String adbShell(String...strings) {
    Log.d(TAG, "adbShell");

    String result = RootUtils.exec("adb shell", strings);

    Log.d(TAG, "adbShell result: "+result);
    return result;
  }

  public static String sudo(String...cmds) {
    Log.d(TAG, "sudo");

    // first try to execute command through adb shell
    // this normally works if no other adb connection is or was present
    String result = adbShell(cmds);

    // check whether command failed due to missing device connection
    // this happens when an adb connection was present at an earlier point in time
    if (result != null && result.contains("device not found")) {
      Log.d(TAG, "command failed due to missing adb connection. Connecting...");

      // connect to adb
      connectAdb();

      // try again
      result = adbShell(cmds);
    }

    // check whether command failed due to "device offline"
    // this happens when more than one client tried to connect. We currently don't
    // have any way to recover from this other than manually restarting devices or
    // disabling and re-enabling debugging under developer options
    if (result != null && result.contains("device offline")) {
      Log.d(TAG, "command failed due to 'device offline'. Unrecoverable error.");
      return null;
    }

    return result;
  }

  private static final String EXIT_MARKER = "castmill-exit:";

  /**
   * Runs commands through the local adb shell. Older adb versions do not
   * pass on the exit status, so the shell prints it after the commands.
   * Returns null when adb is unavailable.
   */
  public static RootUtils.Result run(String...cmds) {
    String[] input = Arrays.copyOf(cmds, cmds.length + 1);
    input[cmds.length] = "echo " + EXIT_MARKER + "$?";
    return parseResult(sudo(input));
  }

  static RootUtils.Result parseResult(String output) {
    if (output == null) return null;
    int marker = output.lastIndexOf(EXIT_MARKER);
    if (marker < 0) return new RootUtils.Result(-1, output);
    int exitCode;
    try {
      exitCode = Integer.parseInt(output.substring(marker + EXIT_MARKER.length()).trim());
    } catch (NumberFormatException e) {
      exitCode = -1;
    }
    String commandOutput = output.substring(0, marker);
    if (commandOutput.endsWith("\n")) {
      commandOutput = commandOutput.substring(0, commandOutput.length() - 1);
    }
    return new RootUtils.Result(exitCode, commandOutput);
  }

  /** Whether commands run through a local adb shell (as shell or root). */
  public static boolean canExec() {
    if (!isRooted()) return false;
    String result = sudo("id");
    return result != null && result.contains("uid=");
  }

  public static boolean isRooted() {
    Log.d(TAG, "isRooted");
    return RootUtils.findBinary("adb");
  }
}
