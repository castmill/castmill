package com.castmill.andromote.root;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.Charset;

/**
 * Runs external processes with a hard timeout.
 *
 * <p>Never calls {@code Process.waitFor()} without a deadline: on Android 5.1 children that call
 * {@code setsid} (the adb client) are never reaped, so {@code waitFor} blocks forever (see
 * agents/packages/player/ANDROID-LEGACY-TROUBLESHOOTING.md). Instead, stdout/stderr are drained in
 * threads and a shell sentinel line marks completion even if the process is not reaped. The
 * process is always destroyed afterwards.
 */
public final class ProcessRunner {
  private static final Charset UTF8 = Charset.forName("UTF-8");
  static final String SENTINEL = "__CM_DONE__";
  private static final int MAX_OUTPUT = 256 * 1024;

  private ProcessRunner() {}

  public static final class Result {
    public final int exitCode;
    public final String stdout;
    public final String stderr;
    public final boolean timedOut;
    public final String error;

    public Result(int exitCode, String stdout, String stderr, boolean timedOut, String error) {
      this.exitCode = exitCode;
      this.stdout = stdout;
      this.stderr = stderr;
      this.timedOut = timedOut;
      this.error = error;
    }

    public boolean ok() {
      return !timedOut && error == null && exitCode == 0;
    }

    @Override
    public String toString() {
      return "exit=" + exitCode + (timedOut ? " (timeout)" : "") + (error != null ? " error=" + error : "");
    }
  }

  /** Runs {@code argv} directly (no stdin). */
  public static Result exec(String[] argv, long timeoutMs) {
    return run(argv, null, false, timeoutMs);
  }

  /**
   * Starts an interactive shell-like program ({@code su}, {@code sh}, {@code adb shell}) and writes
   * {@code script} to its stdin followed by a sentinel {@code echo} that carries the exit code.
   */
  public static Result shell(String[] shellArgv, String script, long timeoutMs) {
    return run(shellArgv, script, true, timeoutMs);
  }

  static Result run(String[] argv, String script, boolean sentinel, long timeoutMs) {
    Process process = null;
    Drainer out = null;
    Drainer err = null;
    try {
      process = new ProcessBuilder(argv).start();
      out = new Drainer(process.getInputStream());
      err = new Drainer(process.getErrorStream());
      out.start();
      err.start();
      OutputStream stdin = process.getOutputStream();
      try {
        if (script != null) {
          StringBuilder sb = new StringBuilder(script);
          if (!script.endsWith("\n")) sb.append('\n');
          if (sentinel) sb.append("echo ").append(SENTINEL).append("$?\n");
          sb.append("exit\n");
          stdin.write(sb.toString().getBytes(UTF8));
          stdin.flush();
        }
      } catch (IOException ignored) {
        // Process exited before reading stdin; its output tells why.
      } finally {
        closeQuietly(stdin);
      }

      long deadline = System.currentTimeMillis() + timeoutMs;
      Integer exit = null;
      while (System.currentTimeMillis() < deadline) {
        if (sentinel) {
          Integer code = parseSentinel(out.text());
          if (code != null) {
            exit = code;
            break;
          }
        }
        try {
          int value = process.exitValue();
          if (!sentinel) {
            exit = value;
          } else {
            // Exited; the sentinel may still be in flight in the drainer.
            out.await(300);
            Integer code = parseSentinel(out.text());
            exit = code != null ? code : (value == 0 ? Integer.valueOf(-2) : Integer.valueOf(value));
          }
          break;
        } catch (IllegalThreadStateException running) {
          sleep(20);
        }
      }
      boolean timedOut = exit == null;
      out.await(200);
      err.await(200);
      return new Result(
          timedOut ? -1 : exit.intValue(), stripSentinel(out.text()), err.text(), timedOut, null);
    } catch (Throwable t) {
      return new Result(
          -1,
          out != null ? stripSentinel(out.text()) : "",
          err != null ? err.text() : "",
          false,
          t.getClass().getSimpleName() + ": " + t.getMessage());
    } finally {
      if (process != null) {
        try {
          process.destroy();
        } catch (Throwable ignored) {
          // already gone
        }
        closeQuietly(process.getInputStream());
        closeQuietly(process.getErrorStream());
      }
    }
  }

  static Integer parseSentinel(String text) {
    int idx = text.lastIndexOf(SENTINEL);
    if (idx < 0) return null;
    int start = idx + SENTINEL.length();
    int end = start;
    while (end < text.length() && Character.isDigit(text.charAt(end))) end++;
    if (end == start || end >= text.length()) return null; // wait for the newline
    try {
      return Integer.valueOf(text.substring(start, end));
    } catch (NumberFormatException e) {
      return null;
    }
  }

  static String stripSentinel(String text) {
    int idx = text.lastIndexOf(SENTINEL);
    return idx < 0 ? text : text.substring(0, idx);
  }

  private static void sleep(long ms) {
    try {
      Thread.sleep(ms);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  static void closeQuietly(Closeable c) {
    if (c == null) return;
    try {
      c.close();
    } catch (Throwable ignored) {
      // ignore
    }
  }

  private static final class Drainer extends Thread {
    private final InputStream in;
    private final ByteArrayOutputStream buf = new ByteArrayOutputStream();

    Drainer(InputStream in) {
      super("proc-drain");
      setDaemon(true);
      this.in = in;
    }

    @Override
    public void run() {
      byte[] b = new byte[4096];
      try {
        int n;
        while ((n = in.read(b)) > 0) {
          synchronized (buf) {
            if (buf.size() < MAX_OUTPUT) buf.write(b, 0, Math.min(n, MAX_OUTPUT - buf.size()));
          }
        }
      } catch (Throwable ignored) {
        // stream closed
      }
    }

    String text() {
      synchronized (buf) {
        try {
          return buf.toString("UTF-8");
        } catch (Exception e) {
          return "";
        }
      }
    }

    void await(long ms) {
      try {
        join(ms);
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
    }
  }
}
