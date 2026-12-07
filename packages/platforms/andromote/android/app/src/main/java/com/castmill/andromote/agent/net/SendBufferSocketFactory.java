package com.castmill.andromote.agent.net;

import java.io.IOException;
import java.net.InetAddress;
import java.net.Socket;
import java.net.SocketException;
import javax.net.SocketFactory;

/**
 * Creates sockets with a capped send buffer (Linux auto-tunes it up to several MB) and Nagle
 * disabled, so small frames and acks are not held back waiting for the peer's delayed ACK.
 */
final class SendBufferSocketFactory extends SocketFactory {
  private final SocketFactory delegate = SocketFactory.getDefault();
  private final int sendBuffer;

  SendBufferSocketFactory(int sendBuffer) {
    this.sendBuffer = sendBuffer;
  }

  private Socket configure(Socket s) {
    try {
      s.setSendBufferSize(sendBuffer);
    } catch (SocketException ignored) {
      // keep the default
    }
    try {
      s.setTcpNoDelay(true);
    } catch (SocketException ignored) {
      // keep the default
    }
    return s;
  }

  @Override
  public Socket createSocket() throws IOException {
    return configure(delegate.createSocket());
  }

  @Override
  public Socket createSocket(String host, int port) throws IOException {
    return configure(delegate.createSocket(host, port));
  }

  @Override
  public Socket createSocket(String host, int port, InetAddress localHost, int localPort)
      throws IOException {
    return configure(delegate.createSocket(host, port, localHost, localPort));
  }

  @Override
  public Socket createSocket(InetAddress host, int port) throws IOException {
    return configure(delegate.createSocket(host, port));
  }

  @Override
  public Socket createSocket(InetAddress address, int port, InetAddress localAddress, int localPort)
      throws IOException {
    return configure(delegate.createSocket(address, port, localAddress, localPort));
  }
}
