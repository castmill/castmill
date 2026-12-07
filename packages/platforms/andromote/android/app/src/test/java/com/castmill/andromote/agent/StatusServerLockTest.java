package com.castmill.andromote.agent;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.castmill.andromote.common.Constants;
import java.io.File;
import org.junit.After;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class StatusServerLockTest {
  @Rule public TemporaryFolder tmp = new TemporaryFolder();

  @After
  public void release() {
    StatusServer.unlockInstance();
  }

  @Test
  public void onlyOneAgentHoldsTheInstanceLock() throws Exception {
    File lock = new File(tmp.getRoot(), Constants.AGENT_LOCK);

    assertTrue(StatusServer.lockInstance(lock));
    assertFalse(StatusServer.lockInstance(lock));

    StatusServer.unlockInstance();
    assertTrue(StatusServer.lockInstance(lock));
  }

  @Test
  public void lockFailsWhenTheStateDirIsMissing() {
    assertFalse(StatusServer.lockInstance(new File(tmp.getRoot(), "missing/agent.lock")));
  }

  @Test
  public void onlyRootAndShellAreAgentUids() {
    assertTrue(Constants.isAgentUid(0));
    assertTrue(Constants.isAgentUid(Constants.SHELL_UID));
    assertFalse(Constants.isAgentUid(10123));
    assertFalse(Constants.isAgentUid(-1));
  }
}
