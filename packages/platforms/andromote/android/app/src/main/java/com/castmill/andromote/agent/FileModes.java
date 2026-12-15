package com.castmill.andromote.agent;

import com.castmill.andromote.root.ProcessRunner;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.ByteArrayOutputStream;
import java.lang.reflect.Method;

/** chmod/chown (android.system.Os on 21+, libcore on 19/20) and small file helpers. */
public final class FileModes {
  private FileModes() {}

  private static Object os() throws Exception {
    try {
      return Class.forName("android.system.Os");
    } catch (ClassNotFoundException e) {
      Class<?> libcore = Class.forName("libcore.io.Libcore");
      return libcore.getField("os").get(null);
    }
  }

  private static Object call(String name, Class<?>[] types, Object... args) throws Exception {
    Object os = os();
    Class<?> c = os instanceof Class ? (Class<?>) os : os.getClass();
    Method m = c.getMethod(name, types);
    return m.invoke(os instanceof Class ? null : os, args);
  }

  /** {@code {st_uid, st_mode}} of {@code f} without following symlinks, or null. */
  public static int[] lstat(File f) {
    try {
      Object st = call("lstat", new Class<?>[] {String.class}, f.getAbsolutePath());
      Class<?> c = st.getClass();
      return new int[] {c.getField("st_uid").getInt(st), c.getField("st_mode").getInt(st)};
    } catch (Throwable t) {
      return null;
    }
  }

  public static boolean chmod(File f, int mode) {
    try {
      call("chmod", new Class<?>[] {String.class, int.class}, f.getAbsolutePath(), mode);
      return true;
    } catch (Throwable t) {
      return ProcessRunner.exec(new String[] {"chmod", Integer.toOctalString(mode), f.getAbsolutePath()}, 5000).ok();
    }
  }

  public static boolean chown(File f, int uid, int gid) {
    try {
      call("chown", new Class<?>[] {String.class, int.class, int.class}, f.getAbsolutePath(), uid, gid);
      return true;
    } catch (Throwable t) {
      return ProcessRunner.exec(new String[] {"chown", uid + ":" + gid, f.getAbsolutePath()}, 5000).ok();
    }
  }

  /** Gives {@code file} the SELinux context of {@code dir} (so the app can read files root created). */
  public static void copySelinuxContext(File dir, File file) {
    try {
      ProcessRunner.Result r = ProcessRunner.exec(new String[] {"ls", "-Zd", dir.getAbsolutePath()}, 5000);
      String ctx = null;
      for (String tok : r.stdout.split("\\s+")) {
        if (tok.startsWith("u:object_r:")) ctx = tok;
      }
      if (ctx != null) ProcessRunner.exec(new String[] {"chcon", ctx, file.getAbsolutePath()}, 5000);
    } catch (Throwable ignored) {
      // SELinux tools unavailable
    }
  }

  public static String readText(File f, int max) {
    byte[] b = readBytes(f, max);
    if (b == null) return null;
    try {
      return new String(b, "UTF-8");
    } catch (Exception e) {
      return null;
    }
  }

  public static byte[] readBytes(File f, int max) {
    if (f == null || !f.isFile()) return null;
    FileInputStream in = null;
    try {
      in = new FileInputStream(f);
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      byte[] buf = new byte[8192];
      int n;
      while ((n = in.read(buf)) > 0) {
        out.write(buf, 0, n);
        if (out.size() > max) return null;
      }
      return out.toByteArray();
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

  /**
   * Writes a private (0600) file atomically: a temp file in the same directory is written, synced
   * and renamed over {@code f}, so a crash or power loss leaves either the old or the new content.
   */
  public static boolean writePrivate(File f, String text) {
    File tmp = new File(f.getParentFile(), f.getName() + ".tmp");
    FileOutputStream out = null;
    boolean written = false;
    try {
      tmp.delete();
      out = new FileOutputStream(tmp);
      chmod(tmp, 0600);
      out.write(text.getBytes("UTF-8"));
      out.getFD().sync();
      written = true;
    } catch (Throwable t) {
      written = false;
    } finally {
      if (out != null) {
        try {
          out.close();
        } catch (Throwable ignored) {
          written = false;
        }
      }
    }
    if (written && tmp.renameTo(f)) return true;
    tmp.delete();
    return false;
  }
}
