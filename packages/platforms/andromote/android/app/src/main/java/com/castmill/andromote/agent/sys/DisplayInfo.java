package com.castmill.andromote.agent.sys;

/** Logical size (in the current rotation), rotation and layer stack of display 0. */
public final class DisplayInfo {
  public final int width;
  public final int height;
  public final int rotation;
  public final int layerStack;
  public final int density;

  public DisplayInfo(int width, int height, int rotation, int layerStack, int density) {
    this.width = width;
    this.height = height;
    this.rotation = rotation;
    this.layerStack = layerStack;
    this.density = density;
  }

  public boolean sameGeometry(DisplayInfo o) {
    return o != null && o.width == width && o.height == height && o.rotation == rotation
        && o.layerStack == layerStack;
  }

  @Override
  public String toString() {
    return width + "x" + height + " rot=" + rotation + " layerStack=" + layerStack + " dpi=" + density;
  }
}
