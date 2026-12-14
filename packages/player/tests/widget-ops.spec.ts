import { expect } from 'chai';
import { describe, it } from 'mocha';
// @ts-ignore Node built-ins have no type declarations in this package.
import { readFileSync } from 'fs';

import {
  applyOps,
  assignIds,
  nodeIdAt,
  resolvePath,
  stripIds,
  templateNodes,
} from '../dist/lint.js';
import * as player from '../dist/index.js';

const { document, cases } = JSON.parse(
  readFileSync(
    new URL('./fixtures/widget-ops-cases.json', import.meta.url),
    'utf8'
  )
);

const MISSING = Symbol('missing');

const at = (doc: any, path: string) => {
  const segs = resolvePath(doc, path);
  if (!segs) return MISSING;
  let value = doc;
  for (const seg of segs) {
    if (Array.isArray(value)) {
      if (!/^\d+$/.test(seg) || Number(seg) >= value.length) return MISSING;
      value = value[Number(seg)];
    } else if (value && typeof value === 'object' && seg in value) {
      value = value[seg];
    } else {
      return MISSING;
    }
  }
  return value;
};

const ids = (template: any) =>
  templateNodes(template).map(({ node }: any) => node.$id);

describe('widget draft ops', () => {
  describe('shared cases (same results as Castmill.Widgets.Authoring.Ops)', () => {
    for (const testCase of cases) {
      it(testCase.name, () => {
        const before = JSON.stringify(document);
        const result = applyOps(document, testCase.ops);
        // Pure: the input document is never changed.
        expect(JSON.stringify(document)).to.equal(before);

        if ('error' in testCase) {
          expect(result.ok).to.equal(false);
          if (!result.ok) {
            expect(result.index).to.equal(testCase.error);
            expect(result.message).to.be.a('string');
          }
          return;
        }

        expect(result.ok, (result as any).message).to.equal(true);
        if (!result.ok) return;
        expect(result.touched).to.deep.equal(testCase.touched);
        expect(result.reads).to.deep.equal(testCase.reads);
        for (const [path, value] of Object.entries(testCase.values || {})) {
          expect(at(result.document, path), path).to.deep.equal(value);
        }
        for (const path of testCase.absent || []) {
          expect(at(result.document, path), path).to.equal(MISSING);
        }
      });
    }
  });

  describe('$ids', () => {
    it('gives added nodes without $id unique ones', () => {
      const result = applyOps(document, [
        {
          op: 'add',
          path: '/template/components/-',
          value: {
            type: 'group',
            components: [{ type: 'text', opts: { text: 'x' } }],
          },
        },
      ]);
      expect(result.ok).to.equal(true);
      if (!result.ok) return;
      const [id1, id2] = result.assignedIds;
      expect(result.assignedIds).to.have.length(2);
      for (const id of result.assignedIds) expect(id).to.match(/^[a-z2-7]{8}$/);
      expect(id1).to.not.equal(id2);
      expect(at(result.document, '/template/components/2/$id')).to.equal(id1);
      expect(at(result.document, `node:${id2}/opts/text`)).to.equal('x');
    });

    it('gives a copied node a new $id and keeps the original', () => {
      const result = applyOps(document, [
        { op: 'copy', from: 'node:a', path: '/template/components/-' },
      ]);
      expect(result.ok).to.equal(true);
      if (!result.ok) return;
      expect(at(result.document, '/template/components/0/$id')).to.equal('a');
      expect(at(result.document, '/template/components/2/$id')).to.equal(
        result.assignedIds[0]
      );
      expect(new Set(ids(result.document.template)).size).to.equal(5);
    });

    it('assigns missing and duplicate ids, and strips them', () => {
      const template = {
        type: 'group',
        components: [
          { $id: 'dup', type: 'text' },
          { $id: 'dup', type: 'text' },
        ],
      };
      const { template: assigned, assignedIds } = assignIds(template);
      expect(assignedIds).to.have.length(2);
      expect(new Set(ids(assigned)).size).to.equal(3);
      expect(ids(assigned)[1]).to.equal('dup');
      expect(JSON.stringify(stripIds(assigned))).to.not.contain('$id');
      expect(template.components[1].$id).to.equal('dup');
    });

    it('finds the deepest node of a pointer', () => {
      expect(
        nodeIdAt(document, '/template/components/1/components/0/opts/text')
      ).to.equal('c');
      expect(nodeIdAt(document, '/settings')).to.equal(null);
    });
  });

  describe('budget (same estimate as Castmill.Widgets.Authoring.Ops)', () => {
    it('counts the key of a replaced property once', () => {
      const big = {
        ...document,
        translations: { en: { x: 'x'.repeat(8_000_000) } },
      };
      for (const op of ['replace', 'add']) {
        const result = applyOps(big, [
          { op, path: '/translations/en/x', value: 'x'.repeat(7_999_999) },
        ]);
        expect(result.ok, (result as any).message).to.equal(true);
        if (!result.ok) return;
        expect((result.document as any).translations.en.x).to.have.length(
          7_999_999
        );
      }
    });

    it('counts a key as its escaped JSON', () => {
      // Each quote takes two bytes of JSON.
      const key = '"'.repeat(1000);
      const empty = { ...document, translations: { p: '' } };
      // The fixture document is ASCII: its JSON length is its byte size.
      const pad = 7_998_500 - JSON.stringify(empty).length;
      const full = { ...empty, translations: { p: 'x'.repeat(pad) } };
      expect(JSON.stringify(full).length).to.equal(7_998_500);
      expect(JSON.stringify({ [key]: '' }).length).to.be.above(1500);

      const result = applyOps(full, [
        { op: 'add', path: `/translations/${key}`, value: '' },
      ]);
      expect(result.ok).to.equal(false);
      if (result.ok) return;
      expect(result.index).to.equal(0);
      expect(result.message).to.match(/^the draft would exceed /);
    });

    it("doesn't lower the size estimate when moving array elements", () => {
      const fixtures = Array.from({ length: 11 }, (_, i) => ({
        name: `f${i}`,
      }));
      const empty = { ...document, fixtures, translations: { p: '' } };
      // The fixture document is ASCII: its JSON length is its byte size.
      const pad = 7_999_995 - JSON.stringify(empty).length;
      const full = { ...empty, translations: { p: 'x'.repeat(pad) } };
      expect(JSON.stringify(full).length).to.equal(7_999_995);

      const moves = Array.from({ length: 20 }, () => ({
        op: 'move',
        from: '/fixtures/10',
        path: '/fixtures/-',
      }));
      const grow = { op: 'add', path: '/translations/q', value: '0123456789' };
      const result = applyOps(full, [...moves, grow]);
      expect(result.ok).to.equal(false);
      if (result.ok) return;
      expect(result.index).to.equal(20);
      expect(result.message).to.match(/^the draft would exceed /);
    });

    it('rejects a too-deep value looking no deeper than the depth limit', () => {
      // A chain of 5000 groups whose `components` reads are counted: work,
      // not time, so the check holds on slow or busy machines.
      let reads = 0;
      let chain: any = { type: 'text' };
      for (let i = 0; i < 5000; i++) {
        const child = [chain];
        chain = { type: 'group' };
        Object.defineProperty(chain, 'components', {
          enumerable: true,
          get: () => (reads++, child),
        });
      }
      const result = applyOps(document, [
        { op: 'add', path: '/template/components/-', value: chain },
      ]);
      expect(result.ok).to.equal(false);
      if (result.ok) return;
      expect(result.message).to.match(/levels deep$/);
      expect(reads).to.be.below(200);
    });
  });

  describe('batches (same limits as Castmill.Widgets.Authoring.Ops)', () => {
    const limits = JSON.parse(
      readFileSync(
        new URL('../src/widgets/template/lint/rules.json', import.meta.url),
        'utf8'
      )
    ).limits;

    it('take at most limits.opsPerBatch ops', () => {
      const op = { op: 'test', path: '/settings', value: document.settings };
      const max = limits.opsPerBatch;

      expect(applyOps(document, Array(max).fill(op)).ok).to.equal(true);

      const result = applyOps(document, Array(max + 1).fill(op));
      expect(result).to.deep.equal({
        ok: false,
        index: null,
        message: `a batch can have at most ${max} ops`,
      });
    });

    it('scan at most limits.nodeScansPerBatch template nodes', function () {
      // A batch of ops on a large template takes a while.
      this.timeout(10_000);
      // Each op that adds, moves or removes nodes scans the template again.
      const size = 2000;
      const large = {
        ...document,
        template: {
          ...document.template,
          components: Array.from({ length: size }, (_, i) => ({
            $id: `n${i + 1}`,
            type: 'text',
          })),
        },
      };
      const adds = Array(300).fill({
        op: 'add',
        path: '/template/components/-',
        value: { type: 'text' },
      });

      const result = applyOps(large, adds);
      expect(result.ok).to.equal(false);
      if (!result.ok) {
        expect(result.message).to.equal(
          'the batch changes the nodes of this template too often; split it'
        );
        // The same range the server's test allows.
        const scans = limits.nodeScansPerBatch;
        expect(result.index).to.be.within(
          Math.floor(scans / (2 * (size + 300))),
          Math.floor(scans / size)
        );
      }

      // Ops that leave the nodes where they are scan it once.
      const tests = Array(300).fill({
        op: 'test',
        path: 'node:n1/type',
        value: 'text',
      });
      expect(applyOps(large, tests).ok).to.equal(true);

      // And a small template takes a full batch of node changes.
      expect(applyOps(document, adds).ok).to.equal(true);
      const moves = Array(300).fill({
        op: 'move',
        from: '/template/components/0',
        path: '/template/components/-',
      });
      expect(applyOps(document, moves).ok).to.equal(true);
    });
  });

  it('is not part of the device bundle', () => {
    expect((player as any).applyOps).to.equal(undefined);
  });

  it('gathers the keys of a batch in linear time', () => {
    // Removing repeated keys by searching the keys before each one made a
    // batch quadratic in its keys: eight times the ops scanned about sixty
    // times the array elements. Work, not time: the count of elements that
    // array searches scan is deterministic, so the check holds on slow or
    // busy machines.
    const indexOf = Array.prototype.indexOf;
    let scanned = 0;
    const work = (n: number) => {
      const ops = Array.from({ length: n }, (_, i) => ({
        op: 'add',
        path: `/translations/k${i}`,
        value: 'x',
      }));
      scanned = 0;
      Array.prototype.indexOf = function (this: unknown[], ...args: any[]) {
        const index = indexOf.apply(this, args as [unknown, number?]);
        scanned += index < 0 ? this.length : index + 1;
        return index;
      };
      try {
        const result = applyOps(document, ops);
        expect(result.ok && result.touched.length).to.equal(n);
      } finally {
        Array.prototype.indexOf = indexOf;
      }
      return Math.max(scanned, 1);
    };

    const small = work(60);
    expect(work(480) / small).to.be.below(10);
  });
});
