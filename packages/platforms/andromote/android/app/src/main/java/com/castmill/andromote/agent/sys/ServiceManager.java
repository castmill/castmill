package com.castmill.andromote.agent.sys;

import android.os.IBinder;
import java.lang.reflect.Method;

/** Reflection access to hidden system services (the agent has no Context). */
public final class ServiceManager {
  private ServiceManager() {}

  private static Method getService;

  public static IBinder getService(String name) throws Exception {
    if (getService == null) {
      getService = Class.forName("android.os.ServiceManager").getMethod("getService", String.class);
    }
    return (IBinder) getService.invoke(null, name);
  }

  /** {@code <stubClass>.Stub.asInterface(ServiceManager.getService(name))}. */
  public static Object getInterface(String name, String interfaceClass) throws Exception {
    IBinder binder = getService(name);
    if (binder == null) throw new IllegalStateException("service " + name + " not found");
    Class<?> stub = Class.forName(interfaceClass + "$Stub");
    return stub.getMethod("asInterface", IBinder.class).invoke(null, binder);
  }

  /** Finds a public method by name and parameter count. */
  public static Method findMethod(Class<?> cls, String name, int paramCount) {
    for (Method m : cls.getMethods()) {
      if (m.getName().equals(name) && m.getParameterTypes().length == paramCount) return m;
    }
    return null;
  }
}
