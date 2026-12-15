package com.castmill.android.app.root;

import android.util.Log;

import java.util.Arrays;

public class SuRoot {

  private static final String TAG = "SuRoot";

  // returns true if device is rooted
  public static boolean isRooted() {
    Log.d(TAG, "isRooted");
    return RootUtils.findBinary("su");
  }

  // returns true if app has root authorizations
  public static boolean hasRoot() {
    return hasRootAfter();
  }

  /**
   * Like {@link #hasRoot()}, first running commands in the same root shell,
   * so they need no extra su request.
   */
  public static boolean hasRootAfter(String... commands) {
    Log.d(TAG, "hasRoot");
    boolean root = false;

    if(isRooted()){
      String[] input = Arrays.copyOf(commands, commands.length + 1);
      input[commands.length] = "id";
      String idResult = sudo(input);
      root = idResult != null && idResult.contains("uid=0");
    }

    Log.e(TAG, "hasRoot = "+root);
    return root;
  }

  public static void requestRoot() {
    Log.d(TAG, "requestRoot");
    if(isRooted()){
      hasRoot();
    }else{
      Log.e(TAG, "sorry, no root");
    }
  }

  public static String sudo(String...strings) {
    Log.d(TAG, "sudo");

    return RootUtils.exec("su", strings);
  }

  /** Runs commands as root; the shell exits with the last command's status. */
  public static RootUtils.Result run(String...strings) {
    return RootUtils.run("su", strings);
  }
}
