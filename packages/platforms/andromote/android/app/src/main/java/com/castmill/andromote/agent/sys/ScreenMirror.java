package com.castmill.andromote.agent.sys;

import android.hardware.display.VirtualDisplay;
import android.os.IBinder;
import android.view.Surface;
import com.castmill.andromote.agent.AgentLog;
import java.lang.reflect.Method;

/**
 * A display that mirrors display 0 into a {@link Surface}.
 *
 * <p>Uses the hidden {@code SurfaceControl} display API first (API 19 to 34; it can create a
 * secure display that also shows secure windows). Android 14 QPR and 15+ removed {@code
 * SurfaceControl.createDisplay}, so it falls back to the hidden static {@code
 * DisplayManager.createVirtualDisplay(String, int, int, int displayIdToMirror, Surface)} (API 34+),
 * which needs no Context and mirrors the display scaled to the requested size.
 *
 * <p>Set the system property {@code castmill.mirror=displaymanager} ({@code app_process
 * -Dcastmill.mirror=displaymanager ...}) to skip SurfaceControl, for testing.
 */
public final class ScreenMirror {
  public static final String SURFACE_CONTROL = "surfacecontrol";
  public static final String DISPLAY_MANAGER = "displaymanager";
  private static final String NAME = "castmill-andromote";

  private final IBinder token;
  private final VirtualDisplay virtualDisplay;
  /** {@link #SURFACE_CONTROL} or {@link #DISPLAY_MANAGER}. */
  public final String method;

  private ScreenMirror(IBinder token, VirtualDisplay virtualDisplay, String method) {
    this.token = token;
    this.virtualDisplay = virtualDisplay;
    this.method = method;
  }

  public static ScreenMirror create(Surface surface, DisplayInfo info, int videoWidth, int videoHeight)
      throws Exception {
    Throwable surfaceControlError = null;
    if (!DISPLAY_MANAGER.equals(System.getProperty("castmill.mirror"))) {
      try {
        IBinder token = SurfaceControlCompat.mirror(surface, info, videoWidth, videoHeight);
        return new ScreenMirror(token, null, SURFACE_CONTROL);
      } catch (Throwable t) {
        surfaceControlError = unwrap(t);
      }
    }
    try {
      VirtualDisplay vd = createVirtualDisplay(surface, videoWidth, videoHeight);
      if (surfaceControlError != null) {
        AgentLog.i("SurfaceControl display unavailable (" + surfaceControlError + "), using DisplayManager");
      }
      return new ScreenMirror(null, vd, DISPLAY_MANAGER);
    } catch (Throwable t) {
      String sc = surfaceControlError != null ? "SurfaceControl: " + surfaceControlError + "; " : "";
      throw new Exception("cannot mirror the display: " + sc + "DisplayManager: " + unwrap(t), t);
    }
  }

  private static VirtualDisplay createVirtualDisplay(Surface surface, int width, int height) throws Exception {
    Method m =
        android.hardware.display.DisplayManager.class.getMethod(
            "createVirtualDisplay", String.class, int.class, int.class, int.class, Surface.class);
    VirtualDisplay vd = (VirtualDisplay) m.invoke(null, NAME, width, height, 0, surface);
    if (vd == null) throw new IllegalStateException("createVirtualDisplay returned null");
    return vd;
  }

  private static Throwable unwrap(Throwable t) {
    while (t instanceof java.lang.reflect.InvocationTargetException && t.getCause() != null) {
      t = t.getCause();
    }
    return t;
  }

  public void release() {
    if (token != null) SurfaceControlCompat.destroyDisplay(token);
    if (virtualDisplay != null) {
      try {
        virtualDisplay.release();
      } catch (Throwable ignored) {
        // already released
      }
    }
  }
}
