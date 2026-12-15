package com.castmill.andromote.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.castmill.andromote.root.ProcessRunner;
import java.io.File;
import java.io.FileOutputStream;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class ApkWatcherTest {
  @Rule public TemporaryFolder tmp = new TemporaryFolder();

  private static void write(File f, String text) throws Exception {
    FileOutputStream out = new FileOutputStream(f);
    try {
      out.write(text.getBytes("UTF-8"));
    } finally {
      out.close();
    }
  }

  @Test
  public void detectsReplacedOrRemovedApk() throws Exception {
    File apk = tmp.newFile("base.apk");
    write(apk, "v1");
    ApkWatcher w = new ApkWatcher(apk.getPath(), apk.lastModified(), apk.length());
    assertFalse(w.changed());

    write(apk, "version2");
    assertTrue(w.changed());

    w = new ApkWatcher(apk.getPath(), apk.lastModified(), apk.length());
    assertTrue(apk.delete());
    assertTrue(w.changed());
  }

  @Test
  public void parsesPmPathOutput() {
    assertEquals(
        "/data/app/com.castmill.andromote-2.apk",
        ApkWatcher.parsePmPath("package:/data/app/com.castmill.andromote-2.apk\n"));
    assertEquals(
        "/data/app/~~x==/com.castmill.andromote-y==/base.apk",
        ApkWatcher.parsePmPath(
            "package:/data/app/~~x==/com.castmill.andromote-y==/split_a.apk\n"
                + "package:/data/app/~~x==/com.castmill.andromote-y==/base.apk\n"));
    assertNull(ApkWatcher.parsePmPath(""));
    assertNull(ApkWatcher.parsePmPath(null));
    assertNull(ApkWatcher.parsePmPath("package:\n"));
  }

  private static ApkWatcher.Lookup pm(int exit, String out, String err, boolean timedOut) {
    return ApkWatcher.interpret(new ProcessRunner.Result(exit, out, err, timedOut, null));
  }

  @Test
  public void treatsOnlyCleanEmptyPmOutputAsMissing() {
    ApkWatcher.Lookup found = pm(0, "package:/data/app/x/base.apk\n", "", false);
    assertTrue(found.ran);
    assertFalse(found.missing);
    assertEquals("/data/app/x/base.apk", found.path);

    assertTrue(pm(0, "", "", false).missing);
    assertTrue(pm(1, "", "", false).missing);

    assertFalse(pm(1, "", "Failure calling service package\n", false).ran);
    assertFalse(pm(0, "Error: Could not access the Package Manager.\n", "", false).ran);
    assertFalse(pm(-1, "", "", true).ran);
    assertFalse(pm(255, "", "", false).missing);
    assertFalse(ApkWatcher.interpret(new ProcessRunner.Result(-1, "", "", false, "spawn failed")).ran);
  }
}
