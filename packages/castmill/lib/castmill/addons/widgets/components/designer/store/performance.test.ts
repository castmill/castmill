import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRoot } from 'solid-js';
import { assignIds } from '@castmill/player/lint';

import { patchStyles } from '../canvas/style-patch';
import { indexNodes } from '../model/tree';
import type { Draft, TemplateNode } from '../model/types';
import type { DraftResponse } from '../services/authoring.service';
import { createDraftStore } from './draft-store';

/** The weather widget: the largest real template (about 570 nodes). */
const weather = JSON.parse(
  readFileSync(
    join(
      __dirname,
      '../../../../../../../../player/tests/fixtures/weather-template.json'
    ),
    'utf8'
  )
);

const FRAME_MS = 16;
const RUNS = 25;

const median = (values: number[]) =>
  values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** A rendered stand-in: one element per node, tagged like the designer player. */
const renderNodes = (template: TemplateNode) => {
  const root = document.createElement('div');
  for (const { id } of indexNodes(template).values()) {
    const el = document.createElement('div');
    el.setAttribute('data-cm-id', id);
    root.appendChild(el);
  }
  return root;
};

describe('designer performance (weather template)', () => {
  it('applies a style edit, re-indexes and patches the preview within a frame', async () => {
    const { template } = assignIds(weather);
    const nodes = indexNodes(template);
    expect(nodes.size).toBeGreaterThan(500);
    // A text node without breakpoint styles: style edits patch it in place.
    const target = Array.from(nodes.values()).find(
      (entry) =>
        entry.node.type === 'text' && entry.node.style && !entry.node.$styles
    )!;
    const response = {
      template,
      options_schema: {},
      data_schema: {},
      translations: {},
      fonts: [],
      assets: {},
      fixtures: [],
      active_fixture: null,
      settings: {},
      widget_id: 1,
      revision: 1,
      report: { valid: true, errors: 0, warnings: 0, findings: [] },
    } as unknown as DraftResponse;
    let dispose!: () => void;
    const store = createRoot((d) => {
      dispose = d;
      return createDraftStore({
        api: {
          getDraft: async () => response,
          // Never confirm: the timing covers local application only.
          patchDraft: () => new Promise(() => {}),
        },
        widgetId: 1,
        debounceMs: 60_000,
      });
    });
    await store.load();
    const preview = renderNodes(template as TemplateNode);

    const times: number[] = [];
    for (let i = 0; i < RUNS + 5; i++) {
      const color = `#${(i % 10).toString().repeat(6)}`;
      const start = performance.now();
      expect(
        store.edit([
          { op: 'add', path: `node:${target.id}/style/color`, value: color },
        ])
      ).toBe(true);
      const doc = store.doc() as Draft;
      // What one edit costs the designer: the node index and the canvas patch.
      indexNodes(doc.template);
      const patched = patchStyles(preview, doc, store.change().touched);
      const elapsed = performance.now() - start;
      expect(patched).toBe(true);
      expect(
        preview.querySelector<HTMLElement>(`[data-cm-id="${target.id}"]`)!.style
          .color
      ).not.toBe('');
      if (i >= 5) times.push(elapsed);
    }
    dispose();
    expect(median(times)).toBeLessThan(FRAME_MS);
  });
});
