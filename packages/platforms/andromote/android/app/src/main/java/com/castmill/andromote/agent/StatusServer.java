package com.castmill.andromote.agent;

import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import android.os.Build;
import com.castmill.andromote.BuildConfig;
import com.castmill.andromote.common.Constants;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;

/**
 * Holds the single-instance lock ({@code agent.lock} in the state dir), serves the status JSON on
 * the abstract socket {@code @castmill_andromote} and writes status.json every 10 s.
 *
 * <p>Any app can bind an abstract socket name, so the name is not the lock: when another app holds
 * it, the agent runs without the socket and the app reads status.json instead. An agent in the
 * other run mode (root or shell, different state dir) holding the name still stops this one.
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

  // Kept for the life of the process; the lock is released when the agent exits or is killed.
  private static RandomAccessFile lockFile;
  private static FileLock lock;

  /** Returns null when another agent is already running. */
  public static StatusServer bind(AgentState state, File stateDir, int appUid) {
    if (!lockInstance(new File(stateDir, Constants.AGENT_LOCK))) return null;
    LocalServerSocket server = null;
    try {
      server = new LocalServerSocket(Constants.AGENT_SOCKET);
    } catch (Throwable t) {
      int holder = socketHolderUid();
      if (holder < 0 || Constants.isAgentUid(holder)) return null;
      AgentLog.w("status socket name held by uid " + holder + "; serving status.json only");
    }
    return new StatusServer(server, state, stateDir, appUid);
  }

  /** Takes the exclusive lock on {@code file}; false when another process (or caller) holds it. */
  static synchronized boolean lockInstance(File file) {
    if (lock != null) return false;
    RandomAccessFile raf = null;
    try {
      raf = new RandomAccessFile(file, "rw");
      FileLock l = raf.getChannel().tryLock();
      if (l == null) {
        raf.close();
        return false;
      }
      lockFile = raf;
      lock = l;
      return true;
    } catch (OverlappingFileLockException e) {
      closeQuietly(raf);
      return false;
    } catch (Throwable t) {
      AgentLog.w("instance lock failed: " + t.getClass().getSimpleName());
      closeQuietly(raf);
      return false;
    }
  }

  /** Releases {@link #lockInstance} (tests). */
  static synchronized void unlockInstance() {
    try {
      if (lock != null) lock.release();
    } catch (Throwable ignored) {
      // ignore
    }
    closeQuietly(lockFile);
    lock = null;
    lockFile = null;
  }

  private static void closeQuietly(RandomAccessFile f) {
    if (f == null) return;
    try {
      f.close();
    } catch (Throwable ignored) {
      // ignore
    }
  }

  /** UID of the process holding the abstract socket name, or -1 when it does not answer. */
  private static int socketHolderUid() {
    LocalSocket s = new LocalSocket();
    try {
      s.connect(new LocalSocketAddress(Constants.AGENT_SOCKET, LocalSocketAddress.Namespace.ABSTRACT));
      return s.getPeerCredentials().getUid();
    } catch (Throwable t) {
      return -1;
    } finally {
      try {
        s.close();
      } catch (Throwable ignored) {
        // ignore
      }
    }
  }

  String statusJson() {
    return state.toJson(pid, uid, Build.VERSION.SDK_INT, BuildConfig.AGENT_VERSION).toString();
  }

  public void start() {
    if (server != null) startSocket();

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

  private void startSocket() {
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
