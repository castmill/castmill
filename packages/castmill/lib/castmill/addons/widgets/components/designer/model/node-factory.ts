import type { TemplateNode } from './types';

/** Component types the simple-mode "Add" palette offers. */
export const PALETTE_TYPES = [
  'text',
  'image',
  'group',
  'qr-code',
  'image-carousel',
  'scroller',
  'paginated-list',
] as const;

export type PaletteType = (typeof PALETTE_TYPES)[number];

/** A neutral placeholder image (inline, so previews need no network). */
export const PLACEHOLDER_IMAGE =
  'data:image/svg+xml;base64,' +
  btoa(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90">' +
      '<rect width="160" height="90" fill="#334155"/>' +
      '<path d="M20 74l34-38 24 26 16-14 46 26z" fill="#64748b"/>' +
      '<circle cx="118" cy="26" r="10" fill="#94a3b8"/></svg>'
  );

const box = (left: string, top: string, width: string, height: string) => ({
  position: 'absolute',
  left,
  top,
  width,
  height,
});

/** Localized default content of new nodes. */
export interface NodeTexts {
  name: (type: PaletteType) => string;
  text: string;
  items: string[];
  url: string;
}

/**
 * A new node of a type: placed absolutely in % and sized in em/% (fontScale
 * templates), with content that renders right away. The caller assigns ids.
 */
export function createNode(type: PaletteType, texts: NodeTexts): TemplateNode {
  const name = texts.name(type);
  const itemText: TemplateNode = {
    type: 'text',
    name: texts.name('text'),
    opts: { text: { key: '$' }, autofit: { maxSize: 5 } },
    style: { height: '100%', color: '#ffffff', 'white-space': 'nowrap' },
  };
  switch (type) {
    case 'text':
      return {
        type,
        name,
        opts: { text: texts.text, autofit: { maxSize: 8 } },
        style: {
          ...box('10%', '10%', '50%', '14%'),
          color: '#ffffff',
          'white-space': 'nowrap',
        },
      };
    case 'image':
      return {
        type,
        name,
        opts: { url: PLACEHOLDER_IMAGE, size: 'cover' },
        style: box('55%', '20%', '35%', '60%'),
      };
    case 'group':
      return {
        type,
        name,
        style: {
          ...box('10%', '30%', '40%', '40%'),
          background: 'rgba(255, 255, 255, 0.12)',
          'border-radius': '1em',
        },
        components: [],
      };
    case 'qr-code':
      return {
        type,
        name,
        opts: { content: texts.url },
        style: {
          ...box('70%', '55%', '20em', '20em'),
          background: '#ffffff',
          padding: '1em',
        },
      };
    case 'image-carousel':
      return {
        type,
        name,
        opts: {
          images: [PLACEHOLDER_IMAGE],
          imageDuration: 5,
          transition: 'fade',
        },
        style: box('0', '0', '100%', '100%'),
      };
    case 'scroller':
      return {
        type,
        name,
        opts: { items: texts.items, direction: 'left', speed: 120, gap: '8em' },
        style: { ...box('0', '85%', '100%', '15%'), overflow: 'hidden' },
        component: {
          type: 'group',
          name: texts.name('group'),
          style: { display: 'flex', 'align-items': 'center', height: '100%' },
          components: [
            { ...itemText, style: { ...itemText.style, height: '60%' } },
          ],
        },
      };
    case 'paginated-list':
      return {
        type,
        name,
        opts: { items: texts.items, pageSize: 3, pageDuration: 5 },
        style: box('10%', '15%', '80%', '70%'),
        component: {
          type: 'group',
          name: texts.name('group'),
          style: { height: '8em', 'margin-bottom': '1em', 'flex-shrink': '0' },
          components: [itemText],
        },
      };
  }
}
