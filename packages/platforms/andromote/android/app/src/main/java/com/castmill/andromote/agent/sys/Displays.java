package com.castmill.andromote.agent.sys;

import android.graphics.Point;
import java.lang.reflect.Field;
import java.lang.reflect.Method;

/** Reads the default display geometry via IDisplayManager, falling back to IWindowManager. */
public final class Displays {
  private Displays() {}

  private static Object displayManager;
  private static Method getDisplayInfo;

  public static synchronized DisplayInfo get() throws Exception {
    try {
      if (displayManager == null) {
        displayManager = ServiceManager.getInterface("display", "android.hardware.display.IDisplayManager");
        getDisplayInfo = displayManager.getClass().getMethod("getDisplayInfo", int.class);
      }
      Object info = getDisplayInfo.invoke(displayManager, 0);
      if (info != null) {
        Class<?> c = info.getClass();
        int w = intField(c, info, "logicalWidth");
        int h = intField(c, info, "logicalHeight");
        int rot = intField(c, info, "rotation");
        int layerStack = intField(c, info, "layerStack");
        int dpi = intFieldOr(c, info, "logicalDensityDpi", 160);
        return new DisplayInfo(w, h, rot, layerStack, dpi);
      }
    } catch (Throwable t) {
      displayManager = null;
    }
    return fromWindowManager();
  }

  private static DisplayInfo fromWindowManager() throws Exception {
    Object wm = ServiceManager.getInterface("window", "android.view.IWindowManager");
    Point size = new Point();
    Method initial = ServiceManager.findMethod(wm.getClass(), "getInitialDisplaySize", 2);
    initial.invoke(wm, 0, size);
    int rotation = 0;
    Method rot = ServiceManager.findMethod(wm.getClass(), "getDefaultDisplayRotation", 0);
    if (rot == null) rot = ServiceManager.findMethod(wm.getClass(), "getRotation", 0);
    if (rot != null) rotation = (Integer) rot.invoke(wm);
    int w = size.x;
    int h = size.y;
    if ((rotation & 1) == 1) {
      int t = w;
      w = h;
      h = t;
    }
    int dpi = 160;
    Method density = ServiceManager.findMethod(wm.getClass(), "getInitialDisplayDensity", 1);
    if (density != null) dpi = (Integer) density.invoke(wm, 0);
    return new DisplayInfo(w, h, rotation, 0, dpi);
  }

  private static int intField(Class<?> c, Object o, String name) throws Exception {
    Field f = c.getField(name);
    return f.getInt(o);
  }

  private static int intFieldOr(Class<?> c, Object o, String name, int def) {
    try {
      return intField(c, o, name);
    } catch (Throwable t) {
      return def;
    }
  }
}
