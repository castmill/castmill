package com.castmill.andromote.agent;

import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Build;
import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.common.Constants;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

/**
 * Holds the abstract socket {@code @castmill_andromote} (single instance lock), answers each
 * connection with the status JSON and writes status.json every 10 s.
 */
public final class StatusServer {
  private static final long WRITE_EVERY_MS = 10_000;

  private final LocalServerSocket server;
  private final AgentState state;
  private final File stateDir;
  private final int appUid;
  private final int pid;
  private final int uid;

  private StatusServer(LocalServerSocket server, AgentState state, File stateDir, int appUid) {
    this.server = server;
    this.state = state;
    this.stateDir = stateDir;
    this.appUid = appUid;
    this.pid = android.os.Process.myPid();
    this.uid = android.os.Process.myUid();
  }

  /** Returns null when another agent already holds the socket. */
  public static StatusServer bind(AgentState state, File stateDir, int appUid) {
    try {
      return new StatusServer(new LocalServerSocket(Constants.AGENT_SOCKET), state, stateDir, appUid);
    } catch (Throwable t) {
      return null;
    }
  }

  String statusJson() {
    return state.toJson(pid, uid, Build.VERSION.SDK_INT, BuildConfig.AGENT_VERSION).toString();
  }

  public void start() {
    Thread accept =
        new Thread("andromote-status-socket") {
          @Override
          public void run() {
            while (true) {
              LocalSocket s = null;
              try {
                s = server.accept();
                OutputStream out = s.getOutputStream();
                out.write(statusJson().getBytes("UTF-8"));
                out.flush();
              } catch (Throwable t) {
                AgentLog.w("status socket: " + t.getClass().getSimpleName());
                sleepQuietly(1000);
              } finally {
                if (s != null) {
                  try {
                    s.close();
                  } catch (Throwable ignored) {
                    // ignore
                  }
                }
              }
            }
          }
        };
    accept.setDaemon(true);
    accept.start();

    Thread writer =
        new Thread("andromote-status-writer") {
          @Override
          public void run() {
            prepareDir();
            while (true) {
              try {
                write();
                AgentLog.trimStdout();
              } catch (Throwable t) {
                AgentLog.w("status write failed", t);
              }
              sleepQuietly(WRITE_EVERY_MS);
            }
          }
        };
    writer.setDaemon(true);
    writer.start();
  }

  private void prepareDir() {
    // Shell mode: the state dir lives in /data/local/tmp; let the app traverse it.
    if (appUid >= 0 && !stateDir.getAbsolutePath().contains("/" + Constants.PACKAGE + "/")) {
      FileModes.chmod(stateDir, 0711);
    }
  }

  /** Rewrites status.json in place so the inode, owner and SELinux label stay as set up once. */
  public synchronized void write() throws Exception {
    File f = new File(stateDir, Constants.STATUS_FILE);
    boolean created = !f.exists();
    byte[] data = statusJson().getBytes("UTF-8");
    FileOutputStream out = new FileOutputStream(f, false);
    try {
      out.write(data);
      out.getFD().sync();
    } finally {
      out.close();
    }
    if (created && appUid >= 0) {
      FileModes.chmod(f, 0644);
      FileModes.chown(f, appUid, appUid);
      FileModes.copySelinuxContext(stateDir, f);
    }
  }

  static void sleepQuietly(long ms) {
    try {
      Thread.sleep(ms);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }
}
