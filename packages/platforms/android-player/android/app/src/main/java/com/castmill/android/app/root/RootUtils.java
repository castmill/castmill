package com.castmill.android.app.root;

import android.util.Log;
import java.io.*;
import java.lang.Exception;
import java.lang.Process;
import java.util.Arrays;

public class RootUtils {
  private static final String TAG = "RootUtils";

  public static boolean findBinary(String binaryName) {
    Log.d(TAG, "findBinary");
    boolean found = false;
    if (!found) {
      String[] places = {"/sbin/", "/system/bin/", "/system/xbin/", "/data/local/xbin/",
        "/data/local/bin/", "/system/sd/xbin/", "/system/bin/failsafe/", "/data/local/"};
      for (String where : places) {
        if ( new File( where + binaryName ).exists() ) {
          found = true;
          break;
        }
      }
    }
    return found;
  }

  /** The exit status and complete standard output of a command. */
  public static final class Result {
    public final int exitCode;
    public final String output;

    public Result(int exitCode, String output) {
      this.exitCode = exitCode;
      this.output = output;
    }

    public boolean succeeded() {
      return exitCode == 0;
    }
  }

  /** The output of a command, or null if it could not run. */
  public static String exec(String cmd, String... input){
    Result result = run(cmd, input);
    return result == null ? null : result.output;
  }

  /**
   * Runs cmd, writes each input line to its standard input followed by
   * "exit", and returns its exit status and complete standard output
   * (without the final line break), or null if it could not run.
   */
  public static Result run(String cmd, String... input){
    return run(false, cmd, input);
  }

  /** The output of a result, or null when the command could not run. */
  public static String runOutput(Result result) {
    return result == null ? null : result.output;
  }

  /** Like {@link #run(String, String...)}, with standard error in the output. */
  public static Result runWithErrors(String cmd, String... input){
    return run(true, cmd, input);
  }

  private static Result run(boolean withErrors, String cmd, String... input){
    Log.d(TAG, "exec " + cmd + Arrays.toString(input));

    Result result = null;
    Process process = null;

    try{
      // adb reports connection errors on standard error.
      process = new ProcessBuilder(cmd.trim().split("\\s+"))
        .redirectErrorStream(withErrors)
        .start();
      DataOutputStream os = new DataOutputStream(process.getOutputStream());
      BufferedReader is = new BufferedReader(new InputStreamReader(process.getInputStream()));

      if(input.length > 0){
        for (String s : input) {
            os.writeBytes(s+"\n");
            os.flush();
        }
        os.writeBytes("exit\n");
        os.flush();
      }

      StringBuilder output = new StringBuilder();
      String line;
      while ((line = is.readLine()) != null) {
        if (output.length() > 0) output.append('\n');
        output.append(line);
      }
      result = new Result(process.waitFor(), output.toString());
    }catch(Exception e){
      Log.d(TAG, "exec failed");
      e.printStackTrace();
    } finally {
      if (process != null) {
        try{
          process.destroy();
        }catch(Exception e){
          Log.d(TAG, "couldn't destroy process");
        }
      }
    }

    Log.d(TAG, "exec result: " + (result == null ? null : result.exitCode));
    return result;
  }
}
