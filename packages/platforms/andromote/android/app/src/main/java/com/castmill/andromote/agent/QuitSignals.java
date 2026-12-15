package com.castmill.andromote.agent;

import com.castmill.andromote.common.Constants;
import java.io.File;
import org.json.JSONObject;

/** Reads whether the user quit a player (unit tested with temporary directories). */
final class QuitSignals {
  /**
   * Views of the primary external storage. Root reads the backing store; the shell user (and
   * devices where it is mounted elsewhere) reads the emulated views.
   */
  static final String[] STORAGE_ROOTS = {
    "/data/media/0", "/storage/emulated/0", "/sdcard", "/mnt/shell/emulated/0"
  };

  private QuitSignals() {}

  static KeepAlivePolicy.Quit read(PlayerTarget t, String bootId) {
    return t.legacy
        ? legacy(Constants.LEGACY_PLAYER_PREFS, STORAGE_ROOTS)
        : capacitor(STORAGE_ROOTS, bootId);
  }

  /**
   * The Capacitor player writes {@link Constants#PLAYER_QUIT_MARKER} to its external files dir on
   * quit and deletes it when it starts. The dir is created on every start, so a missing dir means
   * the marker cannot be read (or the player predates the marker). A marker with the current
   * kernel {@code boot_id} is {@link KeepAlivePolicy.Quit#YES_THIS_BOOT}.
   */
  static KeepAlivePolicy.Quit capacitor(String[] roots, String bootId) {
    boolean readable = false;
    for (String root : roots) {
      File dir = new File(root, "Android/data/" + Constants.PLAYER_PACKAGE + "/files");
      if (!dir.isDirectory()) continue;
      readable = true;
      File marker = new File(dir, Constants.PLAYER_QUIT_MARKER);
      if (marker.exists()) {
        return bootId != null && bootId.equals(markerBootId(marker))
            ? KeepAlivePolicy.Quit.YES_THIS_BOOT
            : KeepAlivePolicy.Quit.YES;
      }
    }
    return readable ? KeepAlivePolicy.Quit.NO : KeepAlivePolicy.Quit.UNKNOWN;
  }

  private static String markerBootId(File marker) {
    String text = FileModes.readText(marker, 4096);
    if (text == null) return null;
    try {
      String id = new JSONObject(text).optString("boot_id", "").trim();
      return id.isEmpty() ? null : id;
    } catch (Exception e) {
      return null;
    }
  }

  /**
   * The legacy player sets {@code QUIT=YES} in its prefs (readable by root) and creates
   * {@code /sdcard/castmill/_castmill_stop.flag} on quit; the flag also exists while its Wi-Fi
   * picker is open. Both are cleared when it starts again.
   */
  static KeepAlivePolicy.Quit legacy(String prefsPath, String[] roots) {
    boolean readable = false;
    String xml = FileModes.readText(new File(prefsPath), 1024 * 1024);
    if (xml != null) {
      readable = true;
      if ("YES".equals(PrefsXml.parseSharedPrefs(xml).get("QUIT"))) return KeepAlivePolicy.Quit.YES;
    }
    File rel = new File(Constants.LEGACY_STOP_FLAG);
    for (String root : roots) {
      File dir = new File(root, rel.getParent());
      if (!dir.isDirectory()) continue;
      readable = true;
      if (new File(dir, rel.getName()).exists()) return KeepAlivePolicy.Quit.YES;
    }
    return readable ? KeepAlivePolicy.Quit.NO : KeepAlivePolicy.Quit.UNKNOWN;
  }
}
