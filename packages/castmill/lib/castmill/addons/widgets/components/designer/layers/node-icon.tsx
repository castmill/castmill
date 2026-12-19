import { Component } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import {
  BsArrowLeftRight,
  BsBoundingBox,
  BsCameraVideo,
  BsCollection,
  BsFonts,
  BsGlobe,
  BsGrid1x2,
  BsImage,
  BsListUl,
  BsQrCode,
  BsSquare,
} from 'solid-icons/bs';

const ICONS: Record<
  string,
  Component<{ class?: string; 'aria-hidden'?: boolean }>
> = {
  text: BsFonts,
  image: BsImage,
  group: BsBoundingBox,
  'qr-code': BsQrCode,
  'image-carousel': BsCollection,
  scroller: BsArrowLeftRight,
  'paginated-list': BsListUl,
  list: BsListUl,
  video: BsCameraVideo,
  web: BsGlobe,
  layout: BsGrid1x2,
};

/** The icon of a template component type. */
export const NodeIcon: Component<{ type: string }> = (props) => (
  <Dynamic
    component={ICONS[props.type] || BsSquare}
    class="designer-node-icon"
    aria-hidden={true}
  />
);
