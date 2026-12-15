import { describe, expect, it } from 'vitest';
import { applyOps, jsonEqual } from '@castmill/player/lint';

import { applyWithInverse } from './inverse';
import {
  duplicateNode,
  insertNode,
  insertTarget,
  moveNode,
  removeNode,
  setAt,
  setKeys,
  wrapInGroup,
} from './node-ops';
import {
  dataKeys,
  makeOption,
  optionKey,
  valueSource,
  dataBinding,
} from './bindings';
import {
  anchorOf,
  anchorStyle,
  motionOf,
  setMotion,
  setVisibility,
  visibilityOf,
  previewTimeOps,
} from './presets';
import { fixFor } from './fixes';
import { createNode, PALETTE_TYPES } from './node-factory';
import { indexNodes, addressOf } from './tree';
import { previewOptions, previewData, resolveAssetRefs } from './preview';
import type { Draft, DraftOp, Finding } from './types';

const draft = (): Draft =>
  ({
    template: {
      $id: 'root0001',
      type: 'group',
      name: 'root',
      fontScale: true,
      style: { width: '100%', height: '100%' },
      components: [
        {
          $id: 'title001',
          type: 'text',
          name: 'title',
          opts: { text: 'Hello' },
          style: {
            position: 'absolute',
            left: '10%',
            top: '5%',
            color: '#ffffff',
          },
        },
        {
          $id: 'box00001',
          type: 'group',
          name: 'box',
          style: {
            position: 'absolute',
            left: '0',
            top: '50%',
            width: '50%',
            height: '50%',
          },
          components: [
            {
              $id: 'image001',
              type: 'image',
              name: 'photo',
              opts: { url: '{{asset:images.logo}}' },
            },
          ],
        },
        {
          $id: 'list0001',
          type: 'paginated-list',
          name: 'list',
          opts: { items: ['a', 'b'] },
          component: {
            $id: 'item0001',
            type: 'text',
            name: 'item',
            opts: { text: { key: '$' } },
          },
        },
      ],
    },
    options_schema: {
      background: { type: 'color', default: '#000000', order: 1 },
    },
    data_schema: { price: { type: 'number', default: 0 } },
    translations: {},
    fonts: [{ name: 'Inter', url: '/fonts/inter.woff2' }],
    assets: {
      images: {
        logo: { url: 'https://cdn.example/logo.png', path: 'images/logo.png' },
      },
    },
    fixtures: [
      {
        name: 'Default',
        options: { background: '#112233' },
        data: { price: 12, meta: { city: 'Lund' } },
      },
    ],
    active_fixture: 'Default',
    settings: { aspect_ratio: '16:9', update_interval_seconds: 60 },
  }) as unknown as Draft;

/** Applies an edit, then its inverse: the document is back where it was. */
const roundTrip = (doc: Draft, ops: DraftOp[]) => {
  const edit = applyWithInverse(doc, ops);
  if ('error' in edit) throw new Error(edit.error);
  const undone = applyOps(edit.document, edit.inverse);
  expect(undone.ok).toBe(true);
  expect(jsonEqual((undone as any).document, doc)).toBe(true);
  return edit;
};

describe('applyWithInverse', () => {
  it('undoes replace, add (new key and array insert) and remove', () => {
    const doc = draft();
    roundTrip(doc, [
      { op: 'replace', path: 'node:title001/style/color', value: '#ff0000' },
    ]);
    roundTrip(doc, [
      { op: 'add', path: 'node:title001/style/font-size', value: '6em' },
    ]);
    roundTrip(doc, [
      { op: 'add', path: 'node:title001/style/color', value: '#00ff00' },
    ]);
    roundTrip(doc, [
      {
        op: 'add',
        path: 'node:root0001/components/-',
        value: { $id: 'new00001', type: 'text', opts: { text: 'x' } },
      },
    ]);
    roundTrip(doc, removeNode('box00001'));
  });

  it('undoes moves between parents, addressing nodes by id', () => {
    const doc = draft();
    const edit = roundTrip(
      doc,
      moveNode(doc, 'title001', { parentId: 'box00001', index: 0 })
    );
    expect(edit.inverse[0]).toMatchObject({
      op: 'move',
      from: 'node:title001',
      path: 'node:root0001/components/0',
    });
    roundTrip(
      doc,
      moveNode(doc, 'list0001', { parentId: 'root0001', index: 0 })
    );
  });

  it('records test guards of the values an edit replaced', () => {
    const edit = applyWithInverse(draft(), [
      { op: 'replace', path: 'node:title001/opts/text', value: 'Bye' },
    ]);
    expect('error' in edit ? null : edit.guards).toEqual([
      { op: 'test', path: 'node:title001/opts/text', value: 'Hello' },
    ]);
  });

  it('reports the failing op', () => {
    expect(
      applyWithInverse(draft(), [{ op: 'remove', path: 'node:nope0000' }])
    ).toMatchObject({ index: 0 });
  });

  it('applies an op on a 227-node template within a frame budget', () => {
    const doc = draft();
    doc.template.components = Array.from({ length: 227 }, (_, i) => ({
      $id: `n${String(i).padStart(7, '0')}`,
      type: 'text',
      opts: { text: `t${i}` },
      style: { color: '#ffffff' },
    }));
    const start = performance.now();
    const edit = applyWithInverse(doc, [
      { op: 'replace', path: 'node:n0000200/style/color', value: '#000000' },
    ]);
    expect('error' in edit).toBe(false);
    expect(performance.now() - start).toBeLessThan(50);
  });
});

describe('node ops', () => {
  it('sets values, creating missing parents, and removes them', () => {
    const doc = draft();
    expect(setAt(doc, 'node:image001/style/width', '10em')).toEqual([
      { op: 'add', path: 'node:image001/style', value: { width: '10em' } },
    ]);
    expect(setAt(doc, 'node:title001/style/color', '#ffffff')).toEqual([]);
    expect(setAt(doc, 'node:title001/style/color', undefined)).toEqual([
      { op: 'remove', path: 'node:title001/style/color' },
    ]);
    const keys = setKeys(doc, 'node:image001/style', {
      left: '1%',
      top: '2%',
      right: undefined,
    });
    const result = applyOps(doc, keys);
    expect(
      result.ok &&
        indexNodes(result.document.template).get('image001')!.node.style
    ).toEqual({ left: '1%', top: '2%' });
  });

  it('inserts new nodes with fresh ids into the selection or after it', () => {
    const doc = draft();
    expect(insertTarget(doc, 'box00001')).toEqual({ parentId: 'box00001' });
    expect(insertTarget(doc, 'title001')).toEqual({
      parentId: 'root0001',
      index: 1,
    });
    expect(insertTarget(doc, null)).toEqual({ parentId: 'root0001' });
    const { ops, id } = insertNode(
      doc,
      { type: 'text', $id: 'title001', opts: { text: 'x' } },
      { parentId: 'root0001', index: 1 }
    );
    expect(id).not.toBe('title001');
    const result = applyOps(doc, ops);
    expect(result.ok && result.assignedIds).toEqual([]);
    expect(
      result.ok && indexNodes(result.document.template).get(id)!.index
    ).toBe(1);
  });

  it('duplicates a subtree with new ids', () => {
    const doc = draft();
    const { ops, id } = duplicateNode(doc, 'box00001');
    const result = applyOps(doc, ops);
    const nodes = result.ok ? indexNodes(result.document.template) : new Map();
    expect(nodes.get(id)!.index).toBe(2);
    expect(nodes.get(id)!.node.components![0].$id).not.toBe('image001');
  });

  it('wraps a node in a group that takes over its placement', () => {
    const doc = draft();
    const { ops, id } = wrapInGroup(doc, 'title001', 'title group');
    const result = applyOps(doc, ops);
    const group = result.ok
      ? indexNodes(result.document.template).get(id)!
      : null;
    expect(group!.node).toMatchObject({
      type: 'group',
      style: { position: 'absolute', left: '10%', top: '5%' },
    });
    expect(group!.node.components![0]).toMatchObject({
      $id: 'title001',
      style: { color: '#ffffff' },
    });
  });

  it('addresses paths relative to the deepest node', () => {
    expect(
      addressOf(draft(), [
        'template',
        'components',
        '1',
        'components',
        '0',
        'opts',
        'url',
      ])
    ).toBe('node:image001/opts/url');
    expect(addressOf(draft(), ['settings', 'aspect_ratio'])).toBe(
      '/settings/aspect_ratio'
    );
  });

  it('creates palette nodes that pass the op language', () => {
    for (const type of PALETTE_TYPES) {
      const node = createNode(type, {
        name: (t) => t,
        text: 'Text',
        items: ['1'],
        url: 'https://example.com',
      });
      const { ops } = insertNode(draft(), node, { parentId: 'root0001' });
      expect(applyOps(draft(), ops).ok).toBe(true);
    }
  });
});

describe('bindings', () => {
  it('classifies value sources', () => {
    expect(valueSource('Hi')).toEqual({ kind: 'fixed', value: 'Hi' });
    expect(valueSource({ key: 'options.title', default: 'x' })).toEqual({
      kind: 'option',
      key: 'title',
    });
    expect(valueSource({ key: 'data.price' })).toEqual({
      kind: 'data',
      key: 'price',
      format: null,
    });
    expect(valueSource({ fmt: '{data.price | number:1}' })).toEqual({
      kind: 'data',
      key: 'price',
      format: 'number:1',
    });
    expect(valueSource({ switch: { key: 'x', cases: {} } })).toEqual({
      kind: 'advanced',
    });
    expect(dataBinding('price', 'number')).toEqual({
      fmt: '{data.price | number}',
    });
  });

  it('"Make it an option" adds a schema field with the current value and binds it', () => {
    const doc = draft();
    const key = optionKey(doc.options_schema, 'title text');
    expect(key).toBe('title_text');
    expect(optionKey({ title_text: {} }, 'title text')).toBe('title_text_2');
    const result = applyOps(
      doc,
      makeOption(doc, 'node:title001/opts/text', key, 'string')
    );
    expect(result.ok).toBe(true);
    const next = (result as any).document as Draft;
    expect(next.options_schema.title_text).toEqual({
      type: 'string',
      order: 2,
      default: 'Hello',
    });
    expect(indexNodes(next.template).get('title001')!.node.opts!.text).toEqual({
      key: 'options.title_text',
      default: 'Hello',
    });
  });

  it('lists data keys from the schema and the active fixture', () => {
    expect(dataKeys(draft()).map((k) => k.key)).toEqual(['meta.city', 'price']);
  });
});

describe('presets', () => {
  it('anchors boxes without transforms', () => {
    const style = anchorStyle(
      { width: '20em', height: '10em' },
      'center',
      'bottom'
    );
    expect(style).toMatchObject({
      left: '0',
      right: '0',
      'margin-left': 'auto',
      bottom: '5%',
      top: undefined,
    });
    expect(anchorOf(JSON.parse(JSON.stringify(style)))).toEqual({
      x: 'center',
      y: 'bottom',
    });
    expect(anchorOf({ position: 'absolute', right: '2%', top: '1%' })).toEqual({
      x: 'end',
      y: 'top',
    });
  });

  it('builds visibility switches with a default', () => {
    const doc = draft();
    const result = applyOps(
      doc,
      setVisibility(doc, 'title001', {
        kind: 'equals',
        key: 'data.state',
        value: 'open',
      })
    );
    const node =
      (result as any).document &&
      indexNodes((result as any).document.template).get('title001')!.node;
    expect(node.when).toEqual({
      switch: { key: 'data.state', cases: { open: true, default: false } },
    });
    expect(visibilityOf(node)).toEqual({
      kind: 'equals',
      key: 'data.state',
      value: 'open',
    });
    expect(visibilityOf({ type: 'text', when: { key: 'data.x' } })).toEqual({
      kind: 'present',
      key: 'data.x',
    });
  });

  it('wraps non-groups for motion and sets the preview frame', () => {
    const doc = draft();
    const { ops, id } = setMotion(
      doc,
      'title001',
      'fade-up',
      300,
      'title (animated)'
    );
    expect(id).not.toBe('title001');
    const result = applyOps(doc, ops);
    const next = (result as any).document as Draft;
    const group = indexNodes(next.template).get(id)!.node;
    expect(motionOf(group)).toEqual({ preset: 'fade-up', delayMs: 300 });
    expect(next.template.previewTime).toBe(1300);
    expect(previewTimeOps(next)).toEqual([]);
  });

  it('uses the image motion for Ken Burns', () => {
    const doc = draft();
    const { ops, id } = setMotion(doc, 'image001', 'ken-burns', 0, 'x');
    expect(id).toBe('image001');
    expect(ops).toEqual([
      { op: 'add', path: 'node:image001/opts/motion', value: 'ken-burns' },
    ]);
  });
});

describe('fixes', () => {
  const finding = (
    rule: string,
    path: string,
    node_id: string | null = null
  ): Finding => ({
    severity: 'error',
    rule,
    path,
    node_id,
    message_key: `templateLint.${rule}`,
    params: {},
  });

  it('fixes mechanical findings', () => {
    const doc = draft();
    doc.template.components![0].style!['font-size'] = '24px';
    doc.template.components![0].when = {
      switch: { key: 'data.x', cases: { a: true } },
    };
    expect(
      fixFor(
        doc,
        finding('font-scale-unit', '/template/components/0/style/font-size'),
        'g'
      )
    ).toEqual([
      { op: 'replace', path: 'node:title001/style/font-size', value: '2.4em' },
    ]);
    expect(
      fixFor(
        doc,
        finding('switch-default', '/template/components/0/when/switch'),
        'g'
      )
    ).toEqual([
      {
        op: 'add',
        path: 'node:title001/when/switch/cases/default',
        value: false,
      },
    ]);
    expect(fixFor(doc, finding('font-required', '/fonts/0'), 'g')).toEqual([
      { op: 'add', path: '/fonts/0/optional', value: true },
    ]);
    const wrap = fixFor(
      doc,
      finding('animated-text', '/template/components/0/animations', 'title001'),
      'g'
    );
    expect(wrap && applyOps(doc, wrap).ok).toBe(true);
    expect(fixFor(doc, finding('unknown-type', '/template'), 'g')).toBeNull();
  });
});

describe('preview', () => {
  it('resolves asset placeholders and merges fixture values over defaults', () => {
    const doc = draft();
    expect(
      resolveAssetRefs(doc.template, doc.assets).components![1].components![0]
        .opts!.url
    ).toBe('https://cdn.example/logo.png');
    expect(resolveAssetRefs('{{asset:images.missing}}', doc.assets)).toBe(
      '{{asset:images.missing}}'
    );
    expect(previewOptions(doc)).toEqual({ background: '#112233' });
    expect(previewData(doc)).toMatchObject({ price: 12 });
  });
});
