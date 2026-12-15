package com.castmill.andromote.agent.input;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class PointerStateTest {
  @Test
  public void tracksPointerIndexes() {
    InputController.PointerState p = new InputController.PointerState(3);
    assertEquals(0, p.add(5));
    assertEquals(1, p.add(2));
    assertEquals(2, p.add(7));
    assertEquals(-1, p.add(9));
    p.remove(2);
    assertEquals(2, p.size());
    assertEquals(5, p.idAt(0));
    assertEquals(7, p.idAt(1));
    assertEquals(1, p.indexOf(7));
    assertEquals(-1, p.indexOf(2));
    p.remove(42);
    assertEquals(2, p.size());
    p.clear();
    assertEquals(0, p.size());
  }
}
