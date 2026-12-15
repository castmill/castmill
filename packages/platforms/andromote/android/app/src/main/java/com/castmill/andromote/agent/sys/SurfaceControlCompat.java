package com.castmill.andromote.agent.sys;

import android.graphics.Rect;
import android.os.IBinder;
import android.view.Surface;
import java.lang.reflect.Method;

/**
 * Hidden {@code android.view.SurfaceControl} display APIs (API 18 to 34; {@code createDisplay} was
 * removed in Android 14 QPR/15), as used by scrcpy. Use {@link ScreenMirror}, which falls back to
 * DisplayManager.
 */
public final class SurfaceControlCompat {
  private SurfaceControlCompat() {}

  private static Class<?> cls() throws ClassNotFoundException {
    return Class.forName("android.view.SurfaceControl");
  }

  public static IBinder createDisplay(String name, boolean secure) throws Exception {
    Method m = cls().getMethod("createDisplay", String.class, boolean.class);
    return (IBinder) m.invoke(null, name, secure);
  }

  public static void openTransaction() throws Exception {
    cls().getMethod("openTransaction").invoke(null);
  }

  public static void closeTransaction() throws Exception {
    cls().getMethod("closeTransaction").invoke(null);
  }

  public static void setDisplaySurface(IBinder token, Surface surface) throws Exception {
    cls().getMethod("setDisplaySurface", IBinder.class, Surface.class).invoke(null, token, surface);
  }

  public static void setDisplayProjection(IBinder token, int orientation, Rect layerStackRect, Rect displayRect)
      throws Exception {
    cls()
        .getMethod("setDisplayProjection", IBinder.class, int.class, Rect.class, Rect.class)
        .invoke(null, token, orientation, layerStackRect, displayRect);
  }

  public static void setDisplayLayerStack(IBinder token, int layerStack) throws Exception {
    cls().getMethod("setDisplayLayerStack", IBinder.class, int.class).invoke(null, token, layerStack);
  }

  public static void destroyDisplay(IBinder token) {
    try {
      cls().getMethod("destroyDisplay", IBinder.class).invoke(null, token);
    } catch (Throwable ignored) {
      // already gone
    }
  }

  /**
   * Creates a virtual display that mirrors {@code layerStack} into {@code surface}. Tries a secure
   * display first (shows secure windows), then a non-secure one.
   */
  public static IBinder mirror(Surface surface, DisplayInfo info, int videoWidth, int videoHeight)
      throws Exception {
    IBinder token;
    try {
      token = createDisplay("castmill-andromote", true);
    } catch (Throwable t) {
      token = createDisplay("castmill-andromote", false);
    }
    try {
      openTransaction();
      try {
        setDisplaySurface(token, surface);
        setDisplayProjection(
            token, 0, new Rect(0, 0, info.width, info.height), new Rect(0, 0, videoWidth, videoHeight));
        setDisplayLayerStack(token, info.layerStack);
      } finally {
        closeTransaction();
      }
    } catch (Exception e) {
      destroyDisplay(token);
      throw e;
    }
    return token;
  }
}
