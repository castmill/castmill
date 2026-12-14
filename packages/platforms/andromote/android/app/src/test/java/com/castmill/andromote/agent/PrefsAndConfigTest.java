package com.castmill.andromote.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.Map;
import java.io.File;
import org.junit.Test;

public class PrefsAndConfigTest {
  static final String CAPACITOR =
      "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n"
          + "    <string name=\"credentials\">{&quot;device&quot;:{&quot;id&quot;:&quot;7c9e&quot;,"
          + "&quot;name&quot;:&quot;Lobby &amp; bar&quot;,&quot;token&quot;:&quot;s3cr&lt;t&quot;}}</string>\n"
          + "    <string name=\"BASE_URL\">https://api.example.com</string>\n"
          + "    <string name=\"empty\" />\n"
          + "    <boolean name=\"flag\" value=\"true\" />\n"
          + "    <int name=\"count\" value=\"3\" />\n"
          + "</map>\n";

  @Test
  public void parsesCapacitorStorage() {
    Map<String, String> p = PrefsXml.parseSharedPrefs(CAPACITOR);
    assertEquals("https://api.example.com", p.get("BASE_URL"));
    assertEquals("", p.get("empty"));
    assertEquals("true", p.get("flag"));
    assertEquals("3", p.get("count"));
    Credentials c = Credentials.parse(p.get("credentials"));
    assertEquals("7c9e", c.deviceId);
    assertEquals("s3cr<t", c.token);
  }

  @Test
  public void parsesLegacyFlatCredentials() {
    String xml = "<map><string name=\"CREDENTIALS\">{&quot;id&quot;:&quot;a&quot;,&quot;token&quot;:&quot;b&quot;}</string></map>";
    Credentials c = Credentials.parse(PrefsXml.parseSharedPrefs(xml).get("CREDENTIALS"));
    assertEquals("a", c.deviceId);
    assertEquals("b", c.token);
  }

  @Test
  public void invalidCredentials() {
    assertNull(Credentials.parse(null));
    assertNull(Credentials.parse("not json"));
    assertNull(Credentials.parse("{\"device\":{\"id\":\"x\"}}"));
    assertTrue(PrefsXml.parseSharedPrefs(null).isEmpty());
  }

  @Test
  public void numericEntities() {
    assertEquals("a&b<>\"'é", PrefsXml.decode("a&amp;b&lt;&gt;&quot;&apos;&#xE9;"));
    assertEquals("A&bogus;", PrefsXml.decode("&#65;&bogus;"));
  }

  static final String SSAID =
      "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n<settings version=\"-1\">\n"
          + "  <setting id=\"0\" name=\"userkey\" value=\"ABCDEF\" package=\"android\" defaultValue=\"ABCDEF\" defaultSysSet=\"true\" tag=\"null\" />\n"
          + "  <setting id=\"3\" name=\"10120\" value=\"3a6f296abd6077f0\" package=\"com.castmill.android.app\" defaultValue=\"3a6f296abd6077f0\" defaultSysSet=\"false\" tag=\"null\" />\n"
          + "  <setting id=\"4\" name=\"10169\" value=\"dc0dde6a03aebc3d\" package=\"com.castmill.andromote\" />\n"
          + "</settings>\n";

  @Test
  public void parsesSsaid() {
    assertEquals("3a6f296abd6077f0", PrefsXml.ssaidFor(SSAID, "com.castmill.android.app"));
    assertEquals("dc0dde6a03aebc3d", PrefsXml.ssaidFor(SSAID, "com.castmill.andromote"));
    assertNull(PrefsXml.ssaidFor(SSAID, "com.other"));
  }

  @Test
  public void parsesSsaidFromAbx() throws Exception {
    AbxWriter w = new AbxWriter();
    w.token(0, 1); // START_DOCUMENT, null
    w.startTag("settings");
    w.attrInt("version", -1);
    for (String[] s :
        new String[][] {
          {"0", "userkey", "ABCDEF", "android"},
          {"3", "10120", "3a6f296abd6077f0", "com.castmill.android.app"},
          {"4", "10169", "q\"&<é", "com.castmill.andromote"}
        }) {
      w.startTag("setting");
      w.attrString("id", s[0]);
      w.attrString("name", s[1]);
      w.attrString("value", s[2]);
      w.attrInterned("package", s[3]);
      w.attrBool("defaultSysSet", false);
      w.endTag("setting");
    }
    w.endTag("settings");
    w.token(1, 1); // END_DOCUMENT, null
    byte[] abx = w.bytes();

    assertTrue(AbxXml.isAbx(abx));
    String xml = AbxXml.toXml(abx);
    assertTrue(xml, xml.startsWith("<settings version=\"-1\"><setting id=\"0\""));
    assertEquals("3a6f296abd6077f0", PrefsXml.ssaidFor(xml, "com.castmill.android.app"));
    assertEquals("q\"&<é", PrefsXml.ssaidFor(xml, "com.castmill.andromote"));
    assertNull(PrefsXml.ssaidFor(xml, "com.other"));
  }

  @Test
  public void abxTypedValuesAndErrors() throws Exception {
    AbxWriter w = new AbxWriter();
    w.startTag("a");
    w.out.write(0xf | (4 << 4)); // ATTRIBUTE, bytes hex
    w.interned("h");
    w.out.writeShort(2);
    w.out.write(new byte[] {(byte) 0xab, 0x01});
    w.out.write(0xf | (5 << 4)); // ATTRIBUTE, bytes base64
    w.interned("b");
    w.out.writeShort(4);
    w.out.write("abcd".getBytes("UTF-8"));
    w.out.write(0xf | (8 << 4)); // ATTRIBUTE, long
    w.interned("l");
    w.out.writeLong(1L << 40);
    w.token(4, 2); // TEXT, string
    w.out.writeUTF("x<y");
    w.endTag("a");
    assertEquals("<a h=\"ab01\" b=\"YWJjZA==\" l=\"1099511627776\">x&lt;y</a>", AbxXml.toXml(w.bytes()));

    assertFalse(AbxXml.isAbx("<?xml".getBytes()));
    assertFalse(AbxXml.isAbx(new byte[] {'A', 'B', 'X'}));
    assertFalse(AbxXml.isAbx(null));
    byte[] truncated = java.util.Arrays.copyOf(w.bytes(), 9);
    try {
      AbxXml.toXml(truncated);
      fail("truncated ABX must not parse");
    } catch (java.io.IOException expected) {
      // EOF or a bad interned reference
    }
  }

  @Test
  public void abxRejectsUnbalancedDocuments() throws Exception {
    // Truncated at a token boundary, after a complete <setting>'s attributes.
    AbxWriter w = new AbxWriter();
    w.token(0, 1);
    w.startTag("settings");
    w.startTag("setting");
    w.attrString("value", "3a6f296abd6077f0");
    w.attrInterned("package", "com.castmill.android.app");
    assertAbxRejected(w.bytes(), "EOF with open elements");
    w.token(1, 1);
    assertAbxRejected(w.bytes(), "END_DOCUMENT with open elements");

    AbxWriter mismatched = new AbxWriter();
    mismatched.startTag("a");
    mismatched.endTag("b");
    assertAbxRejected(mismatched.bytes(), "mismatched end tag");

    AbxWriter stray = new AbxWriter();
    stray.endTag("a");
    assertAbxRejected(stray.bytes(), "end tag without start");

    AbxWriter unclosedSibling = new AbxWriter();
    unclosedSibling.startTag("settings");
    unclosedSibling.endTag("settings");
    unclosedSibling.startTag("namespaceHashes");
    assertAbxRejected(unclosedSibling.bytes(), "unclosed sibling section");

    assertAbxRejected(new AbxWriter().bytes(), "empty document");
  }

  @Test
  public void parsesSsaidFromAbxWithNamespaceHashesSection() throws Exception {
    // Layout of AOSP SettingsState: <settings> then a sibling <namespaceHashes> section.
    AbxWriter w = new AbxWriter();
    w.token(0, 1);
    w.startTag("settings");
    w.attrInt("version", -1);
    w.startTag("setting");
    w.attrString("id", "3");
    w.attrString("name", "10120");
    w.attrString("value", "3a6f296abd6077f0");
    w.attrInterned("package", "com.castmill.android.app");
    w.attrBool("defaultSysSet", false);
    w.endTag("setting");
    w.endTag("settings");
    w.startTag("namespaceHashes");
    w.startTag("namespaceHash");
    w.attrString("namespace", "ns");
    w.attrString("bannedHash", "1234");
    w.endTag("namespaceHash");
    w.endTag("namespaceHashes");
    w.token(1, 1);

    String xml = AbxXml.toXml(w.bytes());
    assertTrue(
        xml,
        xml.endsWith(
            "</settings><namespaceHashes><namespaceHash namespace=\"ns\" bannedHash=\"1234\">"
                + "</namespaceHash></namespaceHashes>"));
    assertEquals("3a6f296abd6077f0", PrefsXml.ssaidFor(xml, "com.castmill.android.app"));
  }

  private static void assertAbxRejected(byte[] abx, String what) {
    try {
      AbxXml.toXml(abx);
      fail(what + " must not parse");
    } catch (java.io.IOException expected) {
      // rejected
    }
  }

  /** Writes ABX like Android's BinaryXmlSerializer. */
  static final class AbxWriter {
    final java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
    final java.io.DataOutputStream out = new java.io.DataOutputStream(buf);
    final java.util.List<String> table = new java.util.ArrayList<String>();

    AbxWriter() throws java.io.IOException {
      out.write(new byte[] {'A', 'B', 'X', 0});
    }

    void token(int event, int type) throws java.io.IOException {
      out.write(event | (type << 4));
    }

    void interned(String s) throws java.io.IOException {
      int i = table.indexOf(s);
      if (i >= 0) {
        out.writeShort(i);
      } else {
        table.add(s);
        out.writeShort(0xffff);
        out.writeUTF(s);
      }
    }

    void startTag(String name) throws java.io.IOException {
      token(2, 3);
      interned(name);
    }

    void endTag(String name) throws java.io.IOException {
      token(3, 3);
      interned(name);
    }

    void attrString(String name, String value) throws java.io.IOException {
      token(15, 2);
      interned(name);
      out.writeUTF(value);
    }

    void attrInterned(String name, String value) throws java.io.IOException {
      token(15, 3);
      interned(name);
      interned(value);
    }

    void attrInt(String name, int value) throws java.io.IOException {
      token(15, 6);
      interned(name);
      out.writeInt(value);
    }

    void attrBool(String name, boolean value) throws java.io.IOException {
      token(15, value ? 12 : 13);
      interned(name);
    }

    byte[] bytes() throws java.io.IOException {
      out.flush();
      return buf.toByteArray();
    }
  }

  @Test
  public void hardwareIdPrefersPlayerSsaidOnScopedApis() {
    Config.Identity a = Config.resolveHardwareId("app", "player", 30);
    assertEquals("player", a.hardwareId);
    assertEquals("ssaid_player", a.source);
    Config.Identity same = Config.resolveHardwareId("x", "x", 30);
    assertEquals("android_id", same.source);
    Config.Identity old = Config.resolveHardwareId("app", "player", 22);
    assertEquals("app", old.hardwareId);
    assertEquals("android_id", old.source);
    assertEquals("android_id", Config.resolveHardwareId("app", null, 30).source);
    assertEquals("p", Config.resolveHardwareId(null, "p", 19).hardwareId);
    assertNull(Config.resolveHardwareId(null, null, 30));
  }

  @Test
  public void baseUrlOrder() {
    assertEquals("https://p", Config.resolveBaseUrl("https://p/", "https://player", "https://arg", "https://def", false));
    assertEquals("https://player", Config.resolveBaseUrl(null, "https://player", "https://arg", "https://def", false));
    assertEquals("https://arg", Config.resolveBaseUrl("junk", "", "https://arg", "https://def", false));
    assertEquals("https://def", Config.resolveBaseUrl(null, null, null, "https://def", false));
    assertNull(Config.resolveBaseUrl(null, null, null, null, true));
  }

  @Test
  public void baseUrlHttpOnlyInDebug() {
    assertEquals("http://p", Config.resolveBaseUrl("http://p", "https://player", null, null, true));
    assertNull(Config.resolveBaseUrl("http://p", "http://player", "http://arg", "http://def", false));
  }

  @Test
  public void explicitHttpServerInReleaseStopsInsteadOfFallingBack() {
    assertNull(Config.resolveBaseUrl("http://p", "https://player", "https://arg", "https://def", false));
    assertNull(Config.resolveBaseUrl(null, "http://self-hosted", "https://castmill.net", "https://def", false));
    assertEquals("https://castmill.net", Config.resolveBaseUrl(null, " ", "https://castmill.net", null, false));
  }

  @Test
  public void sameServerComparesHostAndPort() {
    assertTrue(Config.sameServer("https://castmill.net", "https://CASTMILL.net/"));
    assertTrue(Config.sameServer("http://castmill.net/legacy", "https://castmill.net"));
    assertTrue(Config.sameServer("https://castmill.net:443", "https://castmill.net"));
    assertTrue(Config.sameServer("http://192.168.68.57:4000/legacy", "http://192.168.68.57:4000"));
    assertFalse(Config.sameServer("http://192.168.68.57:4000", "http://192.168.68.57:4001"));
    assertFalse(Config.sameServer("https://self-hosted.example", "https://castmill.net"));
    assertFalse(Config.sameServer(null, "https://castmill.net"));
    assertFalse(Config.sameServer("junk", "https://castmill.net"));
  }

  @Test
  public void legacyServerUrlFromWrapperConfig() {
    assertEquals("http://192.168.68.57:4000/legacy",
        Config.legacyServerUrl("{\"url\": \"http://192.168.68.57:4000/legacy\", \"debug\": false}"));
    assertNull(Config.legacyServerUrl("{\"debug\": false}"));
    assertNull(Config.legacyServerUrl("not json"));
    assertNull(Config.legacyServerUrl(null));
  }

  @Test
  public void provisioningFileTrust() {
    int reg = 0100000;
    assertTrue(Config.isTrustedProvisioningFile(new int[] {2000, reg | 0644}));
    assertTrue(Config.isTrustedProvisioningFile(new int[] {0, reg | 0600}));
    assertFalse(Config.isTrustedProvisioningFile(new int[] {10123, reg | 0644}));
    assertFalse(Config.isTrustedProvisioningFile(new int[] {2000, reg | 0666}));
    assertFalse(Config.isTrustedProvisioningFile(new int[] {0, reg | 0660}));
    assertFalse(Config.isTrustedProvisioningFile(new int[] {2000, 0120000 | 0777}));
    assertFalse(Config.isTrustedProvisioningFile(null));
  }

  @Test
  public void args() {
    Args a =
        Args.parse(new String[] {"--hardware-id", "h", "--state-dir", "/s", "--app-uid", "10169", "--root-mode",
            "su", "--base-url", " ", "--unknown", "--selftest", "/o"});
    assertEquals("h", a.hardwareId);
    assertEquals("/s", a.stateDir);
    assertEquals(10169, a.appUid);
    assertEquals("su", a.rootMode);
    assertNull(a.baseUrl);
    assertEquals("/o", a.selftestDir);
    assertEquals(-1, Args.parse(new String[] {"--app-uid", "x"}).appUid);
  }

  @Test
  public void appBridgeCommands() {
    assertEquals(
        "[am, broadcast, --user, 0, -a, com.castmill.andromote.SESSION_STATE, -n, "
            + "com.castmill.andromote/.SessionStateReceiver, --ez, active, true]",
        AppBridge.sessionStateCommand(true, 30).toString());
    assertEquals(
        "[am, broadcast, -a, com.castmill.andromote.SESSION_STATE, -n, "
            + "com.castmill.andromote/.SessionStateReceiver, --ez, active, false]",
        AppBridge.sessionStateCommand(false, 16).toString());
    assertEquals(
        "[am, start-foreground-service, --user, 0, -n, com.castmill.andromote/.AndromoteService]",
        AppBridge.startServiceCommand(30).toString());
    assertEquals("[am, startservice, --user, 0, -n, com.castmill.andromote/.AndromoteService]",
        AppBridge.startServiceCommand(19).toString());
  }

  @Test
  public void appCmdline() {
    assertTrue(AppBridge.isAppCmdline("com.castmill.andromote\0"));
    assertTrue(AppBridge.isAppCmdline("com.castmill.andromote:bg\0"));
    assertFalse(AppBridge.isAppCmdline("castmill-andromote-agent\0"));
    assertFalse(AppBridge.isAppCmdline("sh\0-c\0com.castmill.andromote\0"));
  }

  @Test
  public void serviceRunningNeedsTheServiceInALiveProcess() {
    String running =
        "ACTIVITY MANAGER SERVICES (dumpsys activity services)\n"
            + "  User 0 active services:\n"
            + "  * ServiceRecord{a4e8546 u0 com.castmill.andromote/.AndromoteService}\n"
            + "    intent={cmp=com.castmill.andromote/.AndromoteService}\n"
            + "    app=ProcessRecord{fd86940 1961:com.castmill.andromote/u0a122}\n";
    assertTrue(AppBridge.serviceRunningIn(running));
    assertFalse(
        AppBridge.serviceRunningIn(
            running.replace("app=ProcessRecord{fd86940 1961:com.castmill.andromote/u0a122}", "app=null")));
    assertFalse(
        AppBridge.serviceRunningIn(
            "  * ServiceRecord{1 u0 com.castmill.andromote/.OtherService}\n"
                + "    app=ProcessRecord{2 1961:com.castmill.andromote/u0a122}\n"
                + "  * ServiceRecord{3 u0 com.castmill.andromote/.AndromoteService}\n"
                + "    app=null\n"));
    assertFalse(AppBridge.serviceRunningIn("ACTIVITY MANAGER SERVICES\n  (nothing)\n"));
    assertFalse(AppBridge.serviceRunningIn(null));
  }

  @Test
  public void writePrivateReplacesTheFileAtomically() throws Exception {
    File dir = java.nio.file.Files.createTempDirectory("fm").toFile();
    File f = new File(dir, "state.json");
    assertTrue(FileModes.writePrivate(f, "one"));
    assertTrue(FileModes.writePrivate(f, "two"));
    assertEquals("two", FileModes.readText(f, 100));
    assertEquals(1, dir.list().length);
  }

  @Test
  public void processGroupParsesProcStatWithSpacesInName() {
    assertEquals(4041, Main.processGroup("4041 (andromote agent) S 1 4041 4032 0 -1 1077944576"));
    assertEquals(-1, Main.processGroup("garbage"));
    assertEquals(-1, Main.processGroup(null));
  }
}
