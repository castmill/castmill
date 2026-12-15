package com.castmill.andromote.agent;

import com.castmill.andromote.root.ProcessRunner;
import java.lang.reflect.Method;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Package of the top (foreground) task. Uses the hidden task API by reflection and falls back to
 * parsing {@code dumpsys activity activities}.
 *
 * <p>{@code getTasks} signatures: API 19 {@code (int, int, IThumbnailReceiver)} on
 * ActivityManagerNative; 21–25 {@code (int, int)} on ActivityManagerNative; 26–28 {@code (int,
 * int)} on ActivityManager.getService(); 29–30 {@code (int)} on ActivityTaskManager.getService();
 * 31+ {@code (int, boolean, boolean)}. Arguments are filled by type, so all of them work.
 */
final class ForegroundApp {
  private static final long DUMPSYS_TIMEOUT_MS = 15_000;
  private static final Pattern RESUMED =
      Pattern.compile(
          "(?:mResumedActivity|ResumedActivity|mFocusedActivity|topResumedActivity)[:=]\\s*"
              + "ActivityRecord\\{\\S+\\s+(?:u\\d+\\s+)?([A-Za-z0-9_.]+)/");

  private static Object service;
  private static Method getTasks;
  private static int reflectionFailures;

  private ForegroundApp() {}

  /** The foreground package, or null when it cannot be determined. */
  static synchronized String topPackage() {
    if (reflectionFailures < 3) {
      try {
        String p = viaReflection();
        reflectionFailures = 0;
        return p;
      } catch (Throwable t) {
        reflectionFailures++;
        service = null;
        getTasks = null;
        AgentLog.w("top task by reflection failed (" + reflectionFailures + "): " + t);
      }
    }
    ProcessRunner.Result r =
        ProcessRunner.exec(new String[] {"dumpsys", "activity", "activities"}, DUMPSYS_TIMEOUT_MS);
    return r.ok() ? parseDumpsys(r.stdout) : null;
  }

  private static String viaReflection() throws Exception {
    if (getTasks == null) {
      service = taskService();
      getTasks = findGetTasks(service.getClass());
      if (getTasks == null) throw new NoSuchMethodException("getTasks");
    }
    Class<?>[] types = getTasks.getParameterTypes();
    Object[] args = new Object[types.length];
    boolean first = true;
    for (int i = 0; i < types.length; i++) {
      if (types[i] == int.class) {
        args[i] = first ? 1 : 0;
        first = false;
      } else if (types[i] == boolean.class) {
        args[i] = false;
      }
    }
    List<?> tasks = (List<?>) getTasks.invoke(service, args);
    if (tasks == null || tasks.isEmpty()) return null;
    Object top = tasks.get(0).getClass().getField("topActivity").get(tasks.get(0));
    return top == null ? null : (String) top.getClass().getMethod("getPackageName").invoke(top);
  }

  private static Object taskService() throws Exception {
    String[][] getters = {
      {"android.app.ActivityTaskManager", "getService"},
      {"android.app.ActivityManager", "getService"},
      {"android.app.ActivityManagerNative", "getDefault"}
    };
    for (String[] g : getters) {
      try {
        Object s = Class.forName(g[0]).getMethod(g[1]).invoke(null);
        if (s != null && findGetTasks(s.getClass()) != null) return s;
      } catch (Throwable ignored) {
        // not on this API level
      }
    }
    throw new ClassNotFoundException("no task service");
  }

  /** The getTasks overload with the fewest parameters whose parameters can be filled. */
  static Method findGetTasks(Class<?> cls) {
    Method best = null;
    for (Method m : cls.getMethods()) {
      if (!m.getName().equals("getTasks") || !List.class.isAssignableFrom(m.getReturnType())) continue;
      Class<?>[] p = m.getParameterTypes();
      if (p.length == 0 || p[0] != int.class) continue;
      if (best == null || p.length < best.getParameterTypes().length) best = m;
    }
    return best;
  }

  /** Package of the resumed activity in {@code dumpsys activity activities} output, or null. */
  static String parseDumpsys(String out) {
    if (out == null) return null;
    Matcher m = RESUMED.matcher(out);
    return m.find() ? m.group(1) : null;
  }
}
