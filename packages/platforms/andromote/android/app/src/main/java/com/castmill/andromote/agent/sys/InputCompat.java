package com.castmill.andromote.agent.sys;

import android.view.InputEvent;
import java.lang.reflect.Method;

/**
 * {@code InputManager.getInstance().injectInputEvent(event, mode)} via reflection. Android 14 moved
 * injection to {@code InputManagerGlobal}; its {@code InputManager.getInstance()} needs an
 * application Context, which app_process does not have.
 */
public final class InputCompat {
  private InputCompat() {}

  public static final int INJECT_ASYNC = 0;
  public static final int INJECT_WAIT_FOR_RESULT = 1;

  private static final String[] MANAGERS = {
    "android.hardware.input.InputManagerGlobal", "android.hardware.input.InputManager"
  };

  private static Object manager;
  private static Method inject;
  private static Method setDisplayId;

  public static synchronized boolean inject(InputEvent event, int mode) throws Exception {
    if (manager == null) {
      Throwable last = null;
      for (String name : MANAGERS) {
        try {
          Class<?> c = Class.forName(name);
          Method m = c.getMethod("injectInputEvent", InputEvent.class, int.class);
          Object instance = c.getMethod("getInstance").invoke(null);
          if (instance == null) continue;
          inject = m;
          manager = instance;
          break;
        } catch (Throwable t) {
          last = t;
        }
      }
      if (manager == null) throw new IllegalStateException("no input manager", last);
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
