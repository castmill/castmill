package com.castmill.andromote.agent.sys;

import android.view.InputEvent;
import java.lang.reflect.Method;

/** {@code InputManager.getInstance().injectInputEvent(event, mode)} via reflection. */
public final class InputCompat {
  private InputCompat() {}

  public static final int INJECT_ASYNC = 0;
  public static final int INJECT_WAIT_FOR_RESULT = 1;

  private static Object manager;
  private static Method inject;
  private static Method setDisplayId;

  public static synchronized boolean inject(InputEvent event, int mode) throws Exception {
    if (manager == null) {
      Class<?> c = Class.forName("android.hardware.input.InputManager");
      manager = c.getMethod("getInstance").invoke(null);
      inject = c.getMethod("injectInputEvent", InputEvent.class, int.class);
    }
    return (Boolean) inject.invoke(manager, event, mode);
  }

  /** Sets the target display on API 29+ (hidden {@code InputEvent.setDisplayId}). */
  public static void setDisplayId(InputEvent event, int displayId) {
    try {
      if (setDisplayId == null) setDisplayId = InputEvent.class.getMethod("setDisplayId", int.class);
      setDisplayId.invoke(event, displayId);
    } catch (Throwable ignored) {
      // not available before API 29
    }
  }
}
