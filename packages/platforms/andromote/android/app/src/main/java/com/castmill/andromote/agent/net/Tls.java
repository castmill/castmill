package com.castmill.andromote.agent.net;

import com.castmill.andromote.agent.AgentLog;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.security.KeyStore;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * TLS for old Android: enables TLS 1.2/1.1 on every socket (disabled by default on API < 20) and
 * trusts the system CAs plus the bundled ISRG Root X1/X2, which Android < 7.1.1 lacks.
 */
public final class Tls {
  private Tls() {}

  static final String[] BUNDLED = {"/isrgrootx1.pem", "/isrg-root-x2.pem"};

  public static final class Setup {
    public final SSLSocketFactory socketFactory;
    public final X509TrustManager trustManager;

    Setup(SSLSocketFactory socketFactory, X509TrustManager trustManager) {
      this.socketFactory = socketFactory;
      this.trustManager = trustManager;
    }
  }

  public static Setup create() throws Exception {
    X509TrustManager system = trustManagerFor(null);
    KeyStore bundled = KeyStore.getInstance(KeyStore.getDefaultType());
    bundled.load(null, null);
    CertificateFactory cf = CertificateFactory.getInstance("X.509");
    int count = 0;
    for (String res : BUNDLED) {
      InputStream in = Tls.class.getResourceAsStream(res);
      if (in == null) {
        AgentLog.w("bundled CA missing: " + res);
        continue;
      }
      try {
        bundled.setCertificateEntry("bundled-" + count++, cf.generateCertificate(in));
      } finally {
        in.close();
      }
    }
    X509TrustManager extra = count > 0 ? trustManagerFor(bundled) : null;
    X509TrustManager tm = extra != null ? new CompositeTrustManager(system, extra) : system;
    SSLContext ctx = SSLContext.getInstance("TLS");
    ctx.init(null, new TrustManager[] {tm}, null);
    return new Setup(new ModernTlsSocketFactory(ctx.getSocketFactory()), tm);
  }

  private static X509TrustManager trustManagerFor(KeyStore ks) throws Exception {
    TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
    tmf.init(ks);
    for (TrustManager t : tmf.getTrustManagers()) {
      if (t instanceof X509TrustManager) return (X509TrustManager) t;
    }
    throw new IllegalStateException("no X509TrustManager");
  }

  /** Delegates only to platform TrustManagerFactory managers; never accepts unverified chains. */
  @android.annotation.SuppressLint("CustomX509TrustManager")
  static final class CompositeTrustManager implements X509TrustManager {
    private final X509TrustManager primary;
    private final X509TrustManager secondary;

    CompositeTrustManager(X509TrustManager primary, X509TrustManager secondary) {
      this.primary = primary;
      this.secondary = secondary;
    }

    @Override
    public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
      primary.checkClientTrusted(chain, authType);
    }

    @Override
    public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
      try {
        primary.checkServerTrusted(chain, authType);
      } catch (CertificateException e) {
        secondary.checkServerTrusted(chain, authType);
      }
    }

    @Override
    public X509Certificate[] getAcceptedIssuers() {
      List<X509Certificate> all = new ArrayList<X509Certificate>();
      all.addAll(Arrays.asList(primary.getAcceptedIssuers()));
      all.addAll(Arrays.asList(secondary.getAcceptedIssuers()));
      return all.toArray(new X509Certificate[0]);
    }
  }

  /** Enables every supported protocol from TLSv1.2 down to TLSv1 on created sockets. */
  static final class ModernTlsSocketFactory extends SSLSocketFactory {
    private static final String[] WANTED = {"TLSv1.3", "TLSv1.2", "TLSv1.1", "TLSv1"};
    private final SSLSocketFactory delegate;

    ModernTlsSocketFactory(SSLSocketFactory delegate) {
      this.delegate = delegate;
    }

    private Socket patch(Socket s) {
      if (s instanceof SSLSocket) {
        SSLSocket ssl = (SSLSocket) s;
        List<String> supported = Arrays.asList(ssl.getSupportedProtocols());
        List<String> enabled = new ArrayList<String>();
        for (String p : WANTED) if (supported.contains(p)) enabled.add(p);
        if (!enabled.isEmpty()) ssl.setEnabledProtocols(enabled.toArray(new String[0]));
      }
      return s;
    }

    @Override
    public String[] getDefaultCipherSuites() {
      return delegate.getDefaultCipherSuites();
    }

    @Override
    public String[] getSupportedCipherSuites() {
      return delegate.getSupportedCipherSuites();
    }

    @Override
    public Socket createSocket(Socket s, String host, int port, boolean autoClose) throws java.io.IOException {
      return patch(delegate.createSocket(s, host, port, autoClose));
    }

    @Override
    public Socket createSocket() throws java.io.IOException {
      return patch(delegate.createSocket());
    }

    @Override
    public Socket createSocket(String host, int port) throws java.io.IOException {
      return patch(delegate.createSocket(host, port));
    }

    @Override
    public Socket createSocket(String host, int port, InetAddress localHost, int localPort)
        throws java.io.IOException {
      return patch(delegate.createSocket(host, port, localHost, localPort));
    }

    @Override
    public Socket createSocket(InetAddress host, int port) throws java.io.IOException {
      return patch(delegate.createSocket(host, port));
    }

    @Override
    public Socket createSocket(InetAddress address, int port, InetAddress localAddress, int localPort)
        throws java.io.IOException {
      return patch(delegate.createSocket(address, port, localAddress, localPort));
    }
  }
}
