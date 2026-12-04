package com.castmill.andromote.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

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
}
