package com.castmill.andromote.agent.sys;

import android.os.Build;
import java.lang.reflect.Method;

/** Power and status bar helpers. */
public final class SystemServices {
  private SystemServices() {}

  /** True if the screen is on (null if unknown). */
  public static Boolean isScreenOn() {
    try {
      Object pm = ServiceManager.getInterface("power", "android.os.IPowerManager");
      String name = Build.VERSION.SDK_INT >= 20 ? "isInteractive" : "isScreenOn";
      Method m = pm.getClass().getMethod(name);
      return (Boolean) m.invoke(pm);
    } catch (Throwable t) {
      return null;
    }
  }

  public static void expandNotifications() throws Exception {
    Object sb = ServiceManager.getInterface("statusbar", "com.android.internal.statusbar.IStatusBarService");
    Method m = ServiceManager.findMethod(sb.getClass(), "expandNotificationsPanel", 0);
    if (m == null) m = ServiceManager.findMethod(sb.getClass(), "expand", 0);
    if (m == null) throw new NoSuchMethodException("expandNotificationsPanel");
    m.invoke(sb);
  }
}
