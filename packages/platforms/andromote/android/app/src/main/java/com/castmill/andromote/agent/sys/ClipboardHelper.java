package com.castmill.andromote.agent.sys;

import android.util.Base64;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * Clipboard helper process for root agents: drops from uid 0 to the shell uid and
 * answers line commands on stdin ({@code G} = get, {@code S <base64>} = set). Replies start with
 * {@code @@} so stray output is ignored.
 */
public final class ClipboardHelper {
  static final int SHELL_UID = 2000;
  private static final long REPLY_TIMEOUT_MS = 5000;

  private ClipboardHelper() {}

  public static void main(String[] args) throws Exception {
    Class<?> p = Class.forName("android.os.Process");
    p.getMethod("setGid", int.class).invoke(null, SHELL_UID);
    p.getMethod("setUid", int.class).invoke(null, SHELL_UID);
    if (android.os.Process.myUid() != SHELL_UID) {
      System.out.println("@@ERR uid");
      return;
    }
    ClipboardCompat cb = new ClipboardCompat();
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
    System.out.println("@@READY");
    System.out.flush();
    String line;
    while ((line = in.readLine()) != null) {
      try {
        if (line.equals("G")) {
          String t = cb.getDirect();
          System.out.println(t == null ? "@@NULL" : "@@OK " + encode(t));
        } else if (line.startsWith("S ")) {
          cb.setDirect(decode(line.substring(2)));
          System.out.println("@@OK");
        } else if (line.equals("Q")) {
          return;
        }
      } catch (Throwable t) {
        System.out.println("@@ERR " + t.getClass().getSimpleName());
      }
      System.out.flush();
    }
  }

  static String encode(String s) throws Exception {
    return Base64.encodeToString(s.getBytes("UTF-8"), Base64.NO_WRAP);
  }

  static String decode(String s) throws Exception {
    return new String(Base64.decode(s, Base64.NO_WRAP), "UTF-8");
  }

  /** Agent side of the helper. */
  static final class Client {
    private final Process process;
    private final OutputStream stdin;
    private final BlockingQueue<String> replies = new LinkedBlockingQueue<String>();
    private volatile boolean alive = true;

    private Client(Process process) {
      this.process = process;
      this.stdin = process.getOutputStream();
      Thread reader =
          new Thread("andromote-clipboard-helper") {
            @Override
            public void run() {
              try {
                BufferedReader r =
                    new BufferedReader(new InputStreamReader(Client.this.process.getInputStream(), "UTF-8"));
                String line;
                while ((line = r.readLine()) != null) {
                  if (line.startsWith("@@")) replies.offer(line.substring(2));
                }
              } catch (Throwable ignored) {
                // process gone
              }
              alive = false;
              replies.offer("ERR exited");
            }
          };
      reader.setDaemon(true);
      reader.start();
    }

    static Client start() throws Exception {
      ProcessBuilder pb =
          new ProcessBuilder("app_process", "/system/bin", ClipboardHelper.class.getName());
      pb.environment().put("CLASSPATH", System.getProperty("java.class.path"));
      pb.redirectErrorStream(true);
      Client c = new Client(pb.start());
      String ready = c.replies.poll(15, TimeUnit.SECONDS);
      if (!"READY".equals(ready)) {
        c.close();
        throw new IllegalStateException("clipboard helper did not start");
      }
      return c;
    }

    boolean alive() {
      return alive;
    }

    private synchronized String request(String cmd) throws Exception {
      replies.clear();
      stdin.write((cmd + "\n").getBytes("UTF-8"));
      stdin.flush();
      String r = replies.poll(REPLY_TIMEOUT_MS, TimeUnit.MILLISECONDS);
      if (r == null) {
        close();
        throw new IllegalStateException("clipboard helper timeout");
      }
      if (r.startsWith("ERR")) throw new IllegalStateException("clipboard helper " + r);
      return r;
    }

    String get() throws Exception {
      String r = request("G");
      if (r.equals("NULL")) return null;
      return r.startsWith("OK ") ? decode(r.substring(3)) : "";
    }

    void set(String text) throws Exception {
      request("S " + encode(text));
    }

    void close() {
      alive = false;
      try {
        stdin.write("Q\n".getBytes("UTF-8"));
        stdin.flush();
      } catch (Throwable ignored) {
        // ignore
      }
      process.destroy();
    }
  }
}
