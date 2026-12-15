import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyOps,
  assignIds,
  lintTemplate,
  stripIds,
} from '@castmill/player/lint';

import { dataBinding, makeOption } from './bindings';
import { createNode, PALETTE_TYPES, PaletteType } from './node-factory';
import { insertNode, setKeys } from './node-ops';
import { anchorStyle, FILL_STYLE, setMotion, setVisibility } from './presets';
import { indexNodes } from './tree';
import type { Draft, DraftOp, TemplateNode } from './types';

/**
 * What the designer writes must pass the player's TemplateLint: builds a
 * widget from every starter through the same op builders the UI uses and
 * lints the result as the server does (ids stripped). Errors fail, and so
 * does any warning but data keys the test binds without sample data.
 */

const STARTERS = join(
  __dirname,
  '../../../../../../../../castmill/priv/widget_starters'
);

const texts = {
  name: (type: PaletteType) => type,
  text: 'Hello',
  items: ['One', 'Two'],
  url: 'https://example.com',
};

const loadStarter = (file: string): Draft => {
  const starter = JSON.parse(readFileSync(join(STARTERS, file), 'utf8'));
  return {
    ...starter,
    template: assignIds(starter.template).template,
  } as Draft;
};

const lint = (doc: Draft) =>
  lintTemplate({ ...doc, template: stripIds(doc.template) } as any);

const errorsOf = (doc: Draft) =>
  lint(doc).filter((finding) => finding.severity === 'error');

describe('designer output passes TemplateLint', () => {
  const files = readdirSync(STARTERS).filter((f) => f.endsWith('.json'));

  it.each(files)('starter %s edited through the UI builders', (file) => {
    let doc = loadStarter(file);
    expect(errorsOf(doc)).toEqual([]);

    const apply = (ops: DraftOp[]) => {
      expect(ops.length).toBeGreaterThan(0);
      const result = applyOps(doc, ops);
      if (!result.ok) throw new Error(result.message);
      doc = result.document as Draft;
    };
    const root = (doc.template as TemplateNode).$id as string;

    const ids: Partial<Record<PaletteType, string>> = {};
    for (const type of PALETTE_TYPES) {
      const inserted = insertNode(doc, createNode(type, texts), {
        parentId: root,
      });
      apply(inserted.ops);
      ids[type] = inserted.id;
    }

    // Content: an option and a data binding with a format.
    apply(makeOption(doc, `node:${ids.text}/opts/text`, 'headline', 'string'));
    apply(
      makeOption(doc, `node:${ids.group}/style/background`, 'tint', 'color')
    );
    apply(
      setKeys(doc, `node:${ids['qr-code']}/opts`, {
        content: dataBinding('link', 'upper'),
      })
    );

    // Layout and style presets.
    const groupStyle = indexNodes(doc.template).get(ids.group!)!.node.style;
    apply(
      setKeys(
        doc,
        `node:${ids.group}/style`,
        anchorStyle(groupStyle, 'center', 'middle')
      )
    );
    apply(setKeys(doc, `node:${ids.image}/style`, FILL_STYLE));

    // Visibility presets.
    apply(
      setVisibility(doc, ids.image!, { kind: 'present', key: 'data.photo' })
    );
    apply(
      setVisibility(doc, ids.scroller!, {
        kind: 'equals',
        key: 'options.mode',
        value: 'ticker',
      })
    );

    // Motion presets: an entrance (wraps the text), a loop, Ken Burns.
    apply(setMotion(doc, ids.text!, 'fade-up', 200, 'group').ops);
    apply(setMotion(doc, ids.group!, 'float', 0, 'group').ops);
    apply(setMotion(doc, ids.image!, 'ken-burns', 0, 'group').ops);

    expect(
      lint(doc)
        .filter((finding) => finding.rule !== 'unbound-data-key')
        .map((finding) => [finding.rule, finding.path])
    ).toEqual([]);
    expect((doc.template as TemplateNode).previewTime).toBeGreaterThan(0);
  });
});
