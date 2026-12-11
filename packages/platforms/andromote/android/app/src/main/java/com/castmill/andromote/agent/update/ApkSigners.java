package com.castmill.andromote.agent.update;

import java.io.File;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Set;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;

/**
 * Verifies an APK's v1 (JAR) signature with {@link JarFile} and returns its signers, so that a
 * downloaded update can be checked against the installed Andromote before it is ever executed.
 * Works without a Context on every API level the agent runs on (Andromote keeps v1 signing, as its
 * minSdk is below 24).
 */
public final class ApkSigners {
  private ApkSigners() {}

  /**
   * SHA-256 digests (hex) of the certificates that signed every entry of {@code apk}.
   *
   * @throws SecurityException if an entry is unsigned, tampered with or signed by other keys
   */
  public static Set<String> of(File apk) throws Exception {
    JarFile jar = new JarFile(apk, true);
    try {
      Set<String> signers = null;
      byte[] buf = new byte[16 * 1024];
      Enumeration<JarEntry> entries = jar.entries();
      while (entries.hasMoreElements()) {
        JarEntry e = entries.nextElement();
        if (e.isDirectory() || e.getName().startsWith("META-INF/")) continue;
        // Certificates are only known (and the digest checked) once the entry was read.
        InputStream in = jar.getInputStream(e);
        try {
          while (in.read(buf) != -1) {
            // drain
          }
        } finally {
          in.close();
        }
        Set<String> s = digests(e.getCertificates());
        if (s.isEmpty()) throw new SecurityException("unsigned entry " + e.getName());
        if (signers == null) signers = s;
        else if (!signers.equals(s)) throw new SecurityException("entries signed by different keys");
      }
      if (signers == null) throw new SecurityException("no signed entries");
      return signers;
    } finally {
      jar.close();
    }
  }

  /** Null when {@code update} is signed like {@code installed}, otherwise why not. */
  public static String mismatch(File installed, File update) {
    Set<String> expected;
    try {
      expected = of(installed);
    } catch (Throwable t) {
      return "cannot read the installed apk's signature: " + t.getMessage();
    }
    try {
      return of(update).equals(expected) ? null : "update is signed with another key";
    } catch (Throwable t) {
      return "update signature is invalid: " + t.getMessage();
    }
  }

  private static Set<String> digests(Certificate[] certs) throws Exception {
    Set<String> out = new HashSet<String>();
    if (certs == null) return out;
    for (Certificate c : certs) {
      byte[] d = MessageDigest.getInstance("SHA-256").digest(c.getEncoded());
      StringBuilder sb = new StringBuilder();
      for (byte b : d) sb.append(String.format("%02x", b & 0xff));
      out.add(sb.toString());
    }
    return out;
  }
}
