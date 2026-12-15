package com.castmill.andromote.agent.sys;

import android.content.ClipData;
import java.lang.reflect.Method;

/**
 * Clipboard through the hidden {@code IClipboard} service. The signatures differ per API level, so
 * methods are picked by parameter count; the calling package name is tried in a fixed order and
 * the first one the service accepts is remembered.
 */
public final class ClipboardCompat {
  private static final String[] PACKAGES = {"com.android.shell", "android", "root"};

  private Object clipboard;
  private Method get;
  private Method set;
  private int getPkg = -1;
  private int setPkg = -1;

  private synchronized void init() throws Exception {
    if (clipboard != null) return;
    clipboard = ServiceManager.getInterface("clipboard", "android.content.IClipboard");
    Class<?> c = clipboard.getClass();
    for (int n = 5; n >= 1 && get == null; n--) {
      Method m = ServiceManager.findMethod(c, "getPrimaryClip", n);
      if (m != null && m.getParameterTypes()[0] == String.class) get = m;
    }
    for (int n = 6; n >= 2 && set == null; n--) {
      Method m = ServiceManager.findMethod(c, "setPrimaryClip", n);
      if (m != null && m.getParameterTypes()[0] == ClipData.class) set = m;
    }
    if (get == null || set == null) throw new NoSuchMethodException("IClipboard methods not found");
  }

  /** Arguments after the leading value: package, then String (attribution tag) / int (user, device). */
  private static Object[] args(Method m, Object first, String pkg, boolean firstIsData) {
    Class<?>[] types = m.getParameterTypes();
    Object[] a = new Object[types.length];
    int i = 0;
    if (firstIsData) a[i++] = first;
    boolean pkgSet = false;
    for (; i < types.length; i++) {
      if (types[i] == String.class) {
        a[i] = pkgSet ? null : pkg;
        pkgSet = true;
      } else if (types[i] == int.class) {
        a[i] = 0;
      } else {
        a[i] = null;
      }
    }
    return a;
  }

  /**
   * The clipboard service validates the calling package against the caller's uid, and uid 0 owns
   * no package ("Unknown package root" on Android 5.1); Android 10+ additionally only lets the
   * focused app, the IME or the shell read it in the background. A root agent therefore uses a
   * helper process that drops to the shell uid ({@code com.android.shell}) on every API level.
   */
  private ClipboardHelper.Client helper;
  private boolean helperFailed;

  private ClipboardHelper.Client helper() {
    if (helperFailed || android.os.Process.myUid() != 0) {
      return null;
    }
    if (helper == null || !helper.alive()) {
      try {
        helper = ClipboardHelper.Client.start();
      } catch (Throwable t) {
        helperFailed = true;
        helper = null;
      }
    }
    return helper;
  }

  public synchronized String getText() throws Exception {
    ClipboardHelper.Client h = helper();
    if (h != null) return h.get();
    return getDirect();
  }

  public synchronized void setText(String text) throws Exception {
    ClipboardHelper.Client h = helper();
    if (h != null) {
      h.set(text);
      return;
    }
    setDirect(text);
  }

  /** Stops the helper process, if any. */
  public synchronized void close() {
    if (helper != null) helper.close();
    helper = null;
  }

  synchronized String getDirect() throws Exception {
    init();
    Throwable last = null;
    int start = getPkg >= 0 ? getPkg : 0;
    for (int p = start; p < PACKAGES.length; p++) {
      try {
        ClipData clip = (ClipData) get.invoke(clipboard, args(get, null, PACKAGES[p], false));
        getPkg = p;
        if (clip == null || clip.getItemCount() == 0) return null;
        CharSequence text = clip.getItemAt(0).getText();
        return text != null ? text.toString() : null;
      } catch (Throwable t) {
        last = t;
        if (getPkg >= 0) break;
      }
    }
    getPkg = -1;
    throw new Exception("clipboard read failed", last);
  }

  synchronized void setDirect(String text) throws Exception {
    init();
    ClipData clip = ClipData.newPlainText(null, text);
    Throwable last = null;
    int start = setPkg >= 0 ? setPkg : 0;
    for (int p = start; p < PACKAGES.length; p++) {
      try {
        set.invoke(clipboard, args(set, clip, PACKAGES[p], true));
        setPkg = p;
        return;
      } catch (Throwable t) {
        last = t;
        if (setPkg >= 0) break;
      }
    }
    setPkg = -1;
    throw new Exception("clipboard write failed", last);
  }
}
