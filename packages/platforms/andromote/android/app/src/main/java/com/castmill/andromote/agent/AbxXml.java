package com.castmill.andromote.agent;

import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

/**
 * Converts Android Binary XML (ABX, {@code BinaryXmlSerializer}, used by system_server for files
 * such as {@code settings_ssaid.xml} on Android 12+) to text XML, so {@link PrefsXml} can parse it.
 *
 * <p>Format: the magic {@code "ABX\0"}, then tokens. Each token byte holds the event in its low
 * nibble and the value type in its high nibble. Strings are Java modified UTF-8 with an unsigned
 * 16-bit length (as {@link DataInputStream#readUTF}); interned strings are an unsigned 16-bit index,
 * where 0xFFFF introduces a new string that is appended to the table. Numbers are big-endian.
 */
public final class AbxXml {
  private AbxXml() {}

  private static final int START_DOCUMENT = 0;
  private static final int END_DOCUMENT = 1;
  private static final int START_TAG = 2;
  private static final int END_TAG = 3;
  private static final int TEXT = 4;
  private static final int CDSECT = 5;
  private static final int ENTITY_REF = 6;
  private static final int IGNORABLE_WHITESPACE = 7;
  private static final int PROCESSING_INSTRUCTION = 8;
  private static final int COMMENT = 9;
  private static final int DOCDECL = 10;
  private static final int ATTRIBUTE = 15;

  private static final int TYPE_NULL = 1;
  private static final int TYPE_STRING = 2;
  private static final int TYPE_STRING_INTERNED = 3;
  private static final int TYPE_BYTES_HEX = 4;
  private static final int TYPE_BYTES_BASE64 = 5;
  private static final int TYPE_INT = 6;
  private static final int TYPE_INT_HEX = 7;
  private static final int TYPE_LONG = 8;
  private static final int TYPE_LONG_HEX = 9;
  private static final int TYPE_FLOAT = 10;
  private static final int TYPE_DOUBLE = 11;
  private static final int TYPE_BOOLEAN_TRUE = 12;
  private static final int TYPE_BOOLEAN_FALSE = 13;

  private static final char[] HEX = "0123456789abcdef".toCharArray();

  public static boolean isAbx(byte[] data) {
    return data != null && data.length >= 4 && data[0] == 'A' && data[1] == 'B' && data[2] == 'X'
        && data[3] == 0;
  }

  /**
   * Text XML for {@code data}; throws on anything that is not well-formed ABX, including a document
   * truncated at a token boundary (elements left open) or mismatched end tags.
   */
  public static String toXml(byte[] data) throws IOException {
    if (!isAbx(data)) throw new IOException("not ABX");
    DataInputStream in = new DataInputStream(new ByteArrayInputStream(data, 4, data.length - 4));
    List<String> interned = new ArrayList<String>();
    StringBuilder out = new StringBuilder(data.length * 2);
    List<String> open = new ArrayList<String>();
    boolean tagOpen = false;
    boolean sawRoot = false;
    while (true) {
      int token = in.read();
      if (token < 0) break;
      int event = token & 0x0f;
      int type = (token >> 4) & 0x0f;
      if (event == ATTRIBUTE) {
        if (!tagOpen) throw new IOException("attribute outside a start tag");
        String name = readInterned(in, interned);
        out.append(' ').append(name).append("=\"");
        escape(out, readValue(in, type, interned));
        out.append('"');
        continue;
      }
      if (tagOpen) {
        out.append('>');
        tagOpen = false;
      }
      switch (event) {
        case START_DOCUMENT:
        case END_DOCUMENT:
          readValue(in, type, interned);
          if (event == END_DOCUMENT) return finish(out, open, sawRoot);
          break;
        case START_TAG:
          {
            // Several top-level elements are allowed: SettingsState writes <namespaceHashes>
            // after </settings>.
            String name = readInterned(in, interned);
            open.add(name);
            sawRoot = true;
            out.append('<').append(name);
            tagOpen = true;
            break;
          }
        case END_TAG:
          {
            String name = readInterned(in, interned);
            if (open.isEmpty() || !open.remove(open.size() - 1).equals(name)) {
              throw new IOException("unexpected end tag " + name);
            }
            out.append("</").append(name).append('>');
            break;
          }
        case TEXT:
        case CDSECT:
        case IGNORABLE_WHITESPACE:
          escape(out, readValue(in, type, interned));
          break;
        case ENTITY_REF:
        case PROCESSING_INSTRUCTION:
        case COMMENT:
        case DOCDECL:
          readValue(in, type, interned);
          break;
        default:
          throw new IOException("unknown ABX token " + token);
      }
    }
    return finish(out, open, sawRoot);
  }

  private static String finish(StringBuilder out, List<String> open, boolean sawRoot)
      throws IOException {
    if (!open.isEmpty()) {
      throw new IOException("truncated ABX: <" + open.get(open.size() - 1) + "> not closed");
    }
    if (!sawRoot) throw new IOException("ABX has no root element");
    return out.toString();
  }

  private static String readInterned(DataInputStream in, List<String> table) throws IOException {
    int ref = in.readUnsignedShort();
    if (ref == 0xffff) {
      String s = in.readUTF();
      table.add(s);
      return s;
    }
    if (ref >= table.size()) throw new IOException("bad interned string " + ref);
    return table.get(ref);
  }

  private static String readValue(DataInputStream in, int type, List<String> interned) throws IOException {
    switch (type) {
      case TYPE_NULL:
        return "";
      case TYPE_STRING:
        return in.readUTF();
      case TYPE_STRING_INTERNED:
        return readInterned(in, interned);
      case TYPE_BYTES_HEX:
      case TYPE_BYTES_BASE64:
        {
          byte[] b = new byte[in.readUnsignedShort()];
          in.readFully(b);
          return type == TYPE_BYTES_HEX ? hex(b) : base64(b);
        }
      case TYPE_INT:
        return String.valueOf(in.readInt());
      case TYPE_INT_HEX:
        return Integer.toHexString(in.readInt());
      case TYPE_LONG:
        return String.valueOf(in.readLong());
      case TYPE_LONG_HEX:
        return Long.toHexString(in.readLong());
      case TYPE_FLOAT:
        return String.valueOf(in.readFloat());
      case TYPE_DOUBLE:
        return String.valueOf(in.readDouble());
      case TYPE_BOOLEAN_TRUE:
        return "true";
      case TYPE_BOOLEAN_FALSE:
        return "false";
      default:
        throw new IOException("unknown ABX type " + type);
    }
  }

  private static String hex(byte[] b) {
    char[] c = new char[b.length * 2];
    for (int i = 0; i < b.length; i++) {
      c[i * 2] = HEX[(b[i] >> 4) & 0x0f];
      c[i * 2 + 1] = HEX[b[i] & 0x0f];
    }
    return new String(c);
  }

  private static String base64(byte[] b) {
    String alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    StringBuilder sb = new StringBuilder((b.length + 2) / 3 * 4);
    for (int i = 0; i < b.length; i += 3) {
      int n = (b[i] & 0xff) << 16;
      if (i + 1 < b.length) n |= (b[i + 1] & 0xff) << 8;
      if (i + 2 < b.length) n |= b[i + 2] & 0xff;
      sb.append(alphabet.charAt((n >> 18) & 63)).append(alphabet.charAt((n >> 12) & 63));
      sb.append(i + 1 < b.length ? alphabet.charAt((n >> 6) & 63) : '=');
      sb.append(i + 2 < b.length ? alphabet.charAt(n & 63) : '=');
    }
    return sb.toString();
  }

  private static void escape(StringBuilder out, String s) {
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '&':
          out.append("&amp;");
          break;
        case '<':
          out.append("&lt;");
          break;
        case '>':
          out.append("&gt;");
          break;
        case '"':
          out.append("&quot;");
          break;
        default:
          out.append(c);
      }
    }
  }
}
