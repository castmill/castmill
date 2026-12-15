package com.castmill.andromote.agent;

import android.util.Log;
import com.castmill.andromote.common.Constants;
import java.io.File;
import java.io.FileOutputStream;
import java.io.PrintWriter;
import java.io.RandomAccessFile;
import java.io.StringWriter;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Agent logging to logcat and {@code <state>/agent.log} (rotated at 1 MiB). Never log tokens,
 * credentials, clipboard text or file data.
 */
public final class AgentLog {
  private static final String TAG = "AndromoteAgent";
  private static File logFile;
  private static File outFile;
  private static boolean echo;

  private AgentLog() {}

  public static synchronized void init(File stateDir, boolean echoToStdout) {
    echo = echoToStdout;
    if (stateDir != null) {
      logFile = new File(stateDir, Constants.AGENT_LOG);
      outFile = new File(stateDir, Constants.AGENT_OUT);
    }
  }

  public static void i(String msg) {
    write("I", msg, null);
  }

  public static void w(String msg) {
    write("W", msg, null);
  }

  public static void w(String msg, Throwable t) {
    write("W", msg, t);
  }

  public static void e(String msg, Throwable t) {
    write("E", msg, t);
  }

  private static synchronized void write(String level, String msg, Throwable t) {
    try {
      if ("E".equals(level)) Log.e(TAG, msg, t);
      else if ("W".equals(level)) Log.w(TAG, msg, t);
      else Log.i(TAG, msg);
    } catch (Throwable ignored) {
      // logcat unavailable (unit tests)
    }
    String line =
        new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US).format(new Date())
            + " " + level + " " + msg;
    if (t != null) {
      StringWriter sw = new StringWriter();
      t.printStackTrace(new PrintWriter(sw));
      line += "\n" + sw;
    }
    if (echo) System.out.println(line);
    if (logFile == null) return;
    FileOutputStream out = null;
    try {
      if (logFile.length() > Constants.MAX_LOG_BYTES) {
        File old = new File(logFile.getPath() + ".1");
        if (old.exists() && !old.delete()) Log.w(TAG, "could not delete old log");
        if (!logFile.renameTo(old)) Log.w(TAG, "could not rotate log");
      }
      out = new FileOutputStream(logFile, true);
      out.write((line + "\n").getBytes("UTF-8"));
    } catch (Throwable ignored) {
      // disk full / read-only
    } finally {
      if (out != null) {
        try {
          out.close();
        } catch (Throwable ignored) {
          // ignore
        }
      }
    }
  }

  /** Truncates agent.out (stdout/stderr of app_process) when it exceeds 1 MiB. */
  public static synchronized void trimStdout() {
    if (outFile == null || outFile.length() <= Constants.MAX_LOG_BYTES) return;
    RandomAccessFile raf = null;
    try {
      raf = new RandomAccessFile(outFile, "rw");
      raf.setLength(0);
    } catch (Throwable ignored) {
      // ignore
    } finally {
      if (raf != null) {
        try {
          raf.close();
        } catch (Throwable ignored) {
          // ignore
        }
      }
    }
  }
}
