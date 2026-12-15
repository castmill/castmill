package com.castmill.andromote;

import android.net.LocalSocket;
import android.net.LocalSocketAddress;
import com.castmill.andromote.common.Constants;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.util.concurrent.Callable;
import org.json.JSONObject;

/**
 * Reads the agent status, from its abstract socket (when held by root or shell) or from
 * status.json.
 */
final class StatusReader {
  private StatusReader() {}

  static JSONObject read(File statusFile) {
    JSONObject fromSocket = readSocket();
    if (fromSocket != null) return fromSocket;
    return readFile(statusFile);
  }

  static final long SOCKET_DEADLINE_MS = 4000;
  private static Thread inFlight;

  /**
   * Reads the socket on a helper thread with an overall deadline: {@code connect()} has no timeout
   * (LocalSocket rejects one) and blocks while another app that took the name leaves its backlog
   * full. At most one read runs; while a stuck one is pending the caller uses status.json.
   */
  static JSONObject readSocket() {
    return readWithDeadline(
        new Callable<JSONObject>() {
          @Override
          public JSONObject call() {
            return readSocketBlocking();
          }
        },
        SOCKET_DEADLINE_MS);
  }

  static JSONObject readWithDeadline(final Callable<JSONObject> read, long deadlineMs) {
    final JSONObject[] result = new JSONObject[1];
    Thread t;
    synchronized (StatusReader.class) {
      if (inFlight != null && inFlight.isAlive()) return null;
      t =
          new Thread("andromote-status-read") {
            @Override
            public void run() {
              try {
                JSONObject o = read.call();
                synchronized (result) {
                  result[0] = o;
                }
              } catch (Throwable ignored) {
                // falls back to status.json
              }
            }
          };
      t.setDaemon(true);
      inFlight = t;
    }
    t.start();
    try {
      t.join(deadlineMs);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    if (t.isAlive()) {
      t.interrupt();
      return null;
    }
    synchronized (result) {
      return result[0];
    }
  }

  private static JSONObject readSocketBlocking() {
    LocalSocket socket = new LocalSocket();
    try {
      socket.connect(
          new LocalSocketAddress(Constants.AGENT_SOCKET, LocalSocketAddress.Namespace.ABSTRACT));
      socket.setSoTimeout(3000);
      // Another app may have taken the name; its status (and pid) must not be trusted.
      if (!Constants.isAgentUid(socket.getPeerCredentials().getUid())) return null;
      return parse(readAll(socket.getInputStream(), 64 * 1024));
    } catch (Throwable t) {
      return null;
    } finally {
      try {
        socket.close();
      } catch (Throwable ignored) {
        // ignore
      }
    }
  }

  static JSONObject readFile(File f) {
    if (f == null) return null;
    FileInputStream in = null;
    try {
      in = new FileInputStream(f);
      return parse(readAll(in, 64 * 1024));
    } catch (Throwable t) {
      return null;
    } finally {
      if (in != null) {
        try {
          in.close();
        } catch (Throwable ignored) {
          // ignore
        }
      }
    }
  }

  static boolean isFresh(JSONObject status, long nowMs) {
    if (status == null) return false;
    long updated = status.optLong("updated_at", 0);
    return updated > 0 && Math.abs(nowMs - updated) < Constants.STATUS_STALE_MS;
  }

  private static JSONObject parse(String text) {
    if (text == null) return null;
    text = text.trim();
    if (text.length() == 0) return null;
    try {
      return new JSONObject(text);
    } catch (Throwable t) {
      return null; // partially written; retried on the next tick
    }
  }

  private static String readAll(InputStream in, int max) throws Exception {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    byte[] buf = new byte[4096];
    int n;
    while ((n = in.read(buf)) > 0 && out.size() < max) out.write(buf, 0, n);
    return out.toString("UTF-8");
  }
}
