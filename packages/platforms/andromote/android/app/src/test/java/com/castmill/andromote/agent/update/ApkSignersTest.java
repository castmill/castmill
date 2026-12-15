package com.castmill.andromote.agent.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipOutputStream;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/** Signs test APKs with the JDK's keytool and jarsigner. */
public class ApkSignersTest {
  @Rule public TemporaryFolder tmp = new TemporaryFolder();

  private File bin;

  @Before
  public void setUp() {
    bin = new File(System.getProperty("java.home"), "bin");
    assumeTrue(new File(bin, "jarsigner").canExecute() && new File(bin, "keytool").canExecute());
  }

  @Test
  public void acceptsAnUpdateSignedWithTheSameKey() throws Exception {
    File installed = signed("installed.apk", "v1", "a");
    File update = signed("update.apk", "v2", "a");
    assertEquals(1, ApkSigners.of(update).size());
    assertNull(ApkSigners.mismatch(installed, update));
  }

  @Test
  public void rejectsAnotherKey() throws Exception {
    assertEquals(
        "update is signed with another key",
        ApkSigners.mismatch(signed("installed.apk", "v1", "a"), signed("update.apk", "v2", "b")));
  }

  @Test
  public void rejectsUnsignedAndTamperedApks() throws Exception {
    File installed = signed("installed.apk", "v1", "a");
    File unsigned = apk("unsigned.apk", "v2");
    assertTrue(ApkSigners.mismatch(installed, unsigned).startsWith("update signature is invalid"));

    File tampered = tmp.newFile("tampered.apk");
    ZipInputStream in = new ZipInputStream(new FileInputStream(signed("update.apk", "v2", "a")));
    ZipOutputStream out = new ZipOutputStream(new FileOutputStream(tampered));
    for (ZipEntry e; (e = in.getNextEntry()) != null; ) {
      out.putNextEntry(new ZipEntry(e.getName()));
      out.write(e.getName().equals("classes.dex") ? bytes("evil") : readAll(in));
      out.closeEntry();
    }
    in.close();
    out.close();
    assertTrue(ApkSigners.mismatch(installed, tampered).startsWith("update signature is invalid"));
  }

  private File apk(String name, String content) throws Exception {
    File f = new File(tmp.getRoot(), name);
    ZipOutputStream out = new ZipOutputStream(new FileOutputStream(f));
    out.putNextEntry(new ZipEntry("classes.dex"));
    out.write(bytes(content));
    out.closeEntry();
    out.putNextEntry(new ZipEntry("res/raw/x"));
    out.write(bytes("x"));
    out.closeEntry();
    out.close();
    return f;
  }

  private File signed(String name, String content, String key) throws Exception {
    File ks = new File(tmp.getRoot(), key + ".jks");
    if (!ks.exists()) {
      exec(
          "keytool", "-genkeypair", "-keystore", ks.getPath(), "-storepass", "secret1",
          "-keypass", "secret1", "-alias", key, "-dname", "CN=" + key, "-keyalg", "RSA",
          "-keysize", "2048", "-validity", "2");
    }
    File f = apk(name, content);
    exec("jarsigner", "-keystore", ks.getPath(), "-storepass", "secret1", f.getPath(), key);
    return f;
  }

  private void exec(String tool, String... args) throws Exception {
    String[] cmd = new String[args.length + 1];
    cmd[0] = new File(bin, tool).getPath();
    System.arraycopy(args, 0, cmd, 1, args.length);
    Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
    String output = new String(readAll(p.getInputStream()), StandardCharsets.UTF_8);
    assertTrue(tool + " timed out", p.waitFor(60, TimeUnit.SECONDS));
    assertEquals(tool + ": " + output, 0, p.exitValue());
  }

  private static byte[] bytes(String s) {
    return s.getBytes(StandardCharsets.UTF_8);
  }

  private static byte[] readAll(InputStream in) throws Exception {
    java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
    byte[] buf = new byte[8192];
    for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
    return out.toByteArray();
  }
}
