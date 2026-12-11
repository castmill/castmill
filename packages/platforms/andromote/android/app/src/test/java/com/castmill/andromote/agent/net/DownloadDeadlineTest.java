package com.castmill.andromote.agent.net;

import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import org.junit.Test;

public class DownloadDeadlineTest {
  @Test
  public void aSlowButSteadyDownloadStopsAtTheDeadline() throws Exception {
    final ServerSocket server = new ServerSocket(0, 1, InetAddress.getLoopbackAddress());
    Thread trickle =
        new Thread(
            new Runnable() {
              @Override
              public void run() {
                try {
                  Socket s = server.accept();
                  OutputStream out = s.getOutputStream();
                  out.write(
                      "HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n".getBytes("US-ASCII"));
                  // One byte every 50 ms never trips the read timeout.
                  for (int i = 0; i < 100000; i++) {
                    out.write('x');
                    out.flush();
                    Thread.sleep(50);
                  }
                } catch (Exception ignored) {
                }
              }
            });
    trickle.setDaemon(true);
    trickle.start();
    File dest = File.createTempFile("download", ".apk");
    long start = System.currentTimeMillis();
    try {
      new ApiClient()
          .download(
              "http://127.0.0.1:" + server.getLocalPort() + "/a.apk", dest, 1 << 20, 1000);
      fail("expected the download to time out");
    } catch (IOException expected) {
      long took = System.currentTimeMillis() - start;
      assertTrue("took " + took + " ms", took < 5000);
    } finally {
      server.close();
      dest.delete();
    }
  }

  @Test(expected = IOException.class)
  public void anExpiredDeadlineDoesNotStartTheRequest() throws Exception {
    new ApiClient().fetchText("http://127.0.0.1:1/manifest.json", 1024, 0);
  }
}
