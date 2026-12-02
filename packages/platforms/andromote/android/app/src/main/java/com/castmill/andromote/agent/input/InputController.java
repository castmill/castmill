package com.castmill.andromote.agent.input;

import android.os.Build;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import com.castmill.andromote.agent.AgentLog;
import com.castmill.andromote.agent.sys.ClipboardCompat;
import com.castmill.andromote.agent.sys.DisplayInfo;
import com.castmill.andromote.agent.sys.InputCompat;
import com.castmill.andromote.agent.sys.SystemServices;
import com.castmill.andromote.root.ProcessRunner;

/** Injects touch, scroll, key, text and navigation input into display 0. */
public final class InputController {
  public static final int KEYCODE_WAKEUP = 224;
  public static final int KEYCODE_PASTE = 279;
  public static final int KEYCODE_APP_SWITCH = 187;

  /** Supplies the current logical display geometry. */
  public interface DisplaySource {
    DisplayInfo display();
  }

  private final DisplaySource displays;
  private final ClipboardCompat clipboard;
  private final MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[10];
  private final MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[10];
  private final PointerState pointers = new PointerState(10);
  private long downTime;
  private KeyCharacterMap charMap;

  public InputController(DisplaySource displays, ClipboardCompat clipboard) {
    this.displays = displays;
    this.clipboard = clipboard;
    for (int i = 0; i < 10; i++) {
      props[i] = new MotionEvent.PointerProperties();
      coords[i] = new MotionEvent.PointerCoords();
    }
  }

  private DisplayInfo display() {
    DisplayInfo d = displays.display();
    if (d == null) throw new IllegalStateException("display unknown");
    return d;
  }

  private static float clamp(double v, int size) {
    return (float) Math.max(0, Math.min(size - 1, v * size));
  }

  /** Touch event; {@code action} is down, move, up or cancel. Coordinates normalized 0..1. */
  public synchronized boolean touch(String action, int id, double nx, double ny) throws Exception {
    DisplayInfo d = display();
    float x = clamp(nx, d.width);
    float y = clamp(ny, d.height);
    long now = SystemClock.uptimeMillis();
    int act;
    int index;
    if ("down".equals(action)) {
      index = pointers.indexOf(id);
      if (index < 0) {
        index = pointers.add(id);
        if (index < 0) return false;
        if (pointers.size() == 1) downTime = now;
        act = pointers.size() == 1
            ? MotionEvent.ACTION_DOWN
            : MotionEvent.ACTION_POINTER_DOWN | (index << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
      } else {
        act = MotionEvent.ACTION_MOVE;
      }
    } else if ("move".equals(action)) {
      index = pointers.indexOf(id);
      if (index < 0) return false;
      act = MotionEvent.ACTION_MOVE;
    } else if ("up".equals(action)) {
      index = pointers.indexOf(id);
      if (index < 0) return false;
      act = pointers.size() == 1
          ? MotionEvent.ACTION_UP
          : MotionEvent.ACTION_POINTER_UP | (index << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
    } else if ("cancel".equals(action)) {
      if (pointers.size() == 0) return false;
      boolean ok = injectMotion(now, MotionEvent.ACTION_CANCEL, pointers.size(), 0);
      pointers.clear();
      return ok;
    } else {
      return false;
    }

    coords[index].x = x;
    coords[index].y = y;
    coords[index].pressure = "up".equals(action) ? 0f : 1f;
    coords[index].size = 1f;
    for (int i = 0; i < pointers.size(); i++) {
      props[i].id = pointers.idAt(i);
      props[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
    }
    boolean ok = injectMotion(now, act, pointers.size(), 0);
    if ("up".equals(action)) {
      // Shift coords down to keep them aligned with the pointer indexes.
      for (int i = index; i < pointers.size() - 1; i++) {
        MotionEvent.PointerCoords t = coords[i];
        coords[i] = coords[i + 1];
        coords[i + 1] = t;
      }
      pointers.remove(id);
    }
    return ok;
  }

  private boolean injectMotion(long now, int action, int count, int buttonState) throws Exception {
    MotionEvent.PointerProperties[] p = new MotionEvent.PointerProperties[count];
    MotionEvent.PointerCoords[] c = new MotionEvent.PointerCoords[count];
    System.arraycopy(props, 0, p, 0, count);
    System.arraycopy(coords, 0, c, 0, count);
    MotionEvent e =
        MotionEvent.obtain(
            downTime, now, action, count, p, c, 0, buttonState, 1f, 1f, 0, 0,
            InputDevice.SOURCE_TOUCHSCREEN, 0);
    try {
      return InputCompat.inject(e, InputCompat.INJECT_ASYNC);
    } finally {
      e.recycle();
    }
  }

  /** Mouse wheel; positive {@code dy} scrolls down, positive {@code dx} scrolls right. */
  public synchronized boolean scroll(double nx, double ny, float dx, float dy) throws Exception {
    DisplayInfo d = display();
    long now = SystemClock.uptimeMillis();
    MotionEvent.PointerProperties p = new MotionEvent.PointerProperties();
    p.id = 0;
    p.toolType = MotionEvent.TOOL_TYPE_MOUSE;
    MotionEvent.PointerCoords c = new MotionEvent.PointerCoords();
    c.x = clamp(nx, d.width);
    c.y = clamp(ny, d.height);
    c.setAxisValue(MotionEvent.AXIS_VSCROLL, -dy);
    c.setAxisValue(MotionEvent.AXIS_HSCROLL, dx);
    MotionEvent e =
        MotionEvent.obtain(
            now, now, MotionEvent.ACTION_SCROLL, 1,
            new MotionEvent.PointerProperties[] {p}, new MotionEvent.PointerCoords[] {c},
            0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_MOUSE, 0);
    try {
      return InputCompat.inject(e, InputCompat.INJECT_ASYNC);
    } finally {
      e.recycle();
    }
  }

  public boolean key(int action, int code, int meta) throws Exception {
    long now = SystemClock.uptimeMillis();
    KeyEvent e =
        new KeyEvent(now, now, action, code, 0, meta, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0,
            InputDevice.SOURCE_KEYBOARD);
    return InputCompat.inject(e, InputCompat.INJECT_ASYNC);
  }

  public boolean press(int code, int meta) throws Exception {
    return key(KeyEvent.ACTION_DOWN, code, meta) & key(KeyEvent.ACTION_UP, code, meta);
  }

  /** Types text; characters the virtual key map cannot produce are pasted via the clipboard. */
  public synchronized void text(String text) throws Exception {
    if (charMap == null) charMap = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
    StringBuilder paste = new StringBuilder();
    for (int i = 0; i < text.length(); ) {
      int cp = text.codePointAt(i);
      char[] chars = Character.toChars(cp);
      i += chars.length;
      KeyEvent[] events = chars.length == 1 ? charMap.getEvents(chars) : null;
      if (events == null) {
        paste.append(chars);
        continue;
      }
      if (paste.length() > 0) {
        pasteText(paste.toString());
        paste.setLength(0);
      }
      for (KeyEvent ev : events) {
        if (!InputCompat.inject(KeyEvent.changeTimeRepeat(ev, SystemClock.uptimeMillis(), 0), InputCompat.INJECT_WAIT_FOR_RESULT)) {
          AgentLog.w("text key injection rejected");
        }
      }
    }
    if (paste.length() > 0) pasteText(paste.toString());
  }

  private void pasteText(String s) throws Exception {
    clipboard.setText(s);
    if (Build.VERSION.SDK_INT >= 24) {
      press(KEYCODE_PASTE, 0);
    } else {
      int meta = KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON;
      key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT, meta);
      press(KeyEvent.KEYCODE_V, meta);
      key(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT, 0);
    }
  }

  /** Navigation buttons from CONTROL "nav". Returns false for unknown actions. */
  public boolean nav(String action) throws Exception {
    if ("back".equals(action)) return press(KeyEvent.KEYCODE_BACK, 0);
    if ("home".equals(action)) return press(KeyEvent.KEYCODE_HOME, 0);
    if ("recents".equals(action)) return press(KEYCODE_APP_SWITCH, 0);
    if ("power".equals(action)) return press(KeyEvent.KEYCODE_POWER, 0);
    if ("volume_up".equals(action)) return press(KeyEvent.KEYCODE_VOLUME_UP, 0);
    if ("volume_down".equals(action)) return press(KeyEvent.KEYCODE_VOLUME_DOWN, 0);
    if ("menu".equals(action)) return press(KeyEvent.KEYCODE_MENU, 0);
    if ("wake".equals(action)) {
      if (Build.VERSION.SDK_INT >= 20) return press(KEYCODE_WAKEUP, 0);
      Boolean on = SystemServices.isScreenOn();
      return on != null && on ? true : press(KeyEvent.KEYCODE_POWER, 0);
    }
    if ("notifications".equals(action)) {
      try {
        SystemServices.expandNotifications();
        return true;
      } catch (Throwable t) {
        String cmd = Build.VERSION.SDK_INT >= 26 ? "cmd statusbar expand-notifications" : "service call statusbar 1";
        return ProcessRunner.shell(new String[] {"/system/bin/sh"}, cmd, 10_000).ok();
      }
    }
    return false;
  }

  /** Active pointer ids in index order (pure, unit tested). */
  public static final class PointerState {
    private final int[] ids;
    private int size;

    public PointerState(int max) {
      ids = new int[max];
    }

    public int size() {
      return size;
    }

    public int idAt(int index) {
      return ids[index];
    }

    public int indexOf(int id) {
      for (int i = 0; i < size; i++) if (ids[i] == id) return i;
      return -1;
    }

    /** Adds {@code id}; returns its index or -1 if full. */
    public int add(int id) {
      if (size >= ids.length) return -1;
      ids[size] = id;
      return size++;
    }

    public void remove(int id) {
      int i = indexOf(id);
      if (i < 0) return;
      System.arraycopy(ids, i + 1, ids, i, size - i - 1);
      size--;
    }

    public void clear() {
      size = 0;
    }
  }
}
