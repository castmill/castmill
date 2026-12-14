import { expect } from 'chai';
import { describe, it } from 'mocha';
// @ts-ignore Node built-ins have no type declarations in this package.
import { readFileSync } from 'fs';

import {
  describeLintFinding,
  lastLintWork,
  lintTemplate,
  TEMPLATE_LINT_RULES,
} from '../dist/lint.js';
import * as player from '../dist/index.js';

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
  );

const { cases } = fixture('template-lint-cases.json');

const project = (findings: any[]) =>
  findings.map(({ severity, rule, path, node_name, params }) => ({
    severity,
    rule,
    path,
    node_name,
    params,
  }));

describe('template lint', () => {
  describe('shared cases (same report as Castmill.Widgets.TemplateLint)', () => {
    for (const testCase of cases) {
      it(testCase.name, () => {
        const findings = lintTemplate(testCase.widget, { data: testCase.data });
        expect(project(findings)).to.deep.equal(testCase.expected);
        if (testCase.messages) {
          expect(findings.map(describeLintFinding)).to.deep.equal(
            testCase.messages
          );
        }
        for (const finding of findings) {
          expect(finding.message_key).to.equal(`templateLint.${finding.rule}`);
          expect(finding.severity).to.equal(
            TEMPLATE_LINT_RULES.rules[finding.rule].severity
          );
        }
      });
    }

    it('cover every rule', () => {
      const covered = new Set(
        cases.flatMap((c: any) => c.expected.map((f: any) => f.rule))
      );
      // template-size and template-depth need generated templates, see below.
      const rules = Object.keys(TEMPLATE_LINT_RULES.rules).filter(
        (rule) => rule !== 'template-size' && rule !== 'template-depth'
      );
      expect(rules.filter((rule) => !covered.has(rule))).to.deep.equal([]);
    });
  });

  it('reads date fields with the date formatter tokens', () => {
    expect(TEMPLATE_LINT_RULES.dateTokens).to.deep.equal(player.DATE_TOKENS);
  });

  it('pages active-only lists with the player default page size', () => {
    expect(TEMPLATE_LINT_RULES.activePageSize).to.equal(
      player.ACTIVE_PAGE_SIZE
    );
  });

  it('lists unknown animated properties with work linear in their number', () => {
    // Work is every element a linear array search scans: deterministic,
    // unlike time.
    const lint = (count: number) => {
      const from: Record<string, number> = {};
      for (let i = 0; i < count; i++) from[`p${i}`] = 0;
      const template = {
        type: 'group',
        name: 'root',
        components: [],
        animations: [{ keyframes: [{ from }, { to: from }] }],
      };
      const indexOf = Array.prototype.indexOf;
      let scanned = 0;
      Array.prototype.indexOf = function (this: unknown[], ...args) {
        scanned += this.length;
        return indexOf.apply(this, args as [unknown, number?]);
      };
      try {
        return { findings: lintTemplate({ template }), scanned };
      } finally {
        Array.prototype.indexOf = indexOf;
      }
    };
    const small = lint(500);
    const big = lint(1000);
    expect(small.findings).to.have.length(500);
    expect(big.findings).to.have.length(1000);
    // Twice the properties cost about twice the work, not four times.
    expect(big.scanned).to.be.below(3 * small.scanned);
  });

  it('warns about templates over the size limit', () => {
    const limit = TEMPLATE_LINT_RULES.limits.templateBytes;
    const template = {
      type: 'text',
      name: 't',
      opts: { text: 'é'.repeat(limit / 2) },
    };
    const bytes = Buffer.byteLength(JSON.stringify(template));
    const findings = lintTemplate({ template });
    expect(project(findings)).to.deep.equal([
      {
        severity: 'warning',
        rule: 'template-size',
        path: '/template',
        node_name: null,
        params: { bytes, limit },
      },
    ]);
  });

  it('checks nested first bindings with work linear in their depth', () => {
    // Work is every read of the `first` bindings: deterministic, unlike time.
    let reads = 0;
    const counted = (value: object) =>
      new Proxy(value, {
        get: (target, key, receiver) => {
          reads++;
          return Reflect.get(target, key, receiver);
        },
      });
    // A layout whose containers are `levels` nested single-entry firsts.
    const lint = (levels: number) => {
      let containers: any = [{ playlist: { key: 'options.p' } }];
      for (let i = 0; i < levels; i++)
        containers = counted({ first: [containers] });
      reads = 0;
      const findings = lintTemplate({
        template: { type: 'layout', name: 'root', opts: { containers } },
      });
      return { findings, reads };
    };
    const small = lint(10);
    const big = lint(20);
    expect(small.findings).to.deep.equal([]);
    expect(big.findings).to.deep.equal([]);
    // Twice the nesting costs at most a few times the work, never twice it
    // per level.
    expect(big.reads).to.be.below(6 * small.reads);
  });

  it('lists nested switches, conds and firsts with work linear in their depth', () => {
    // Work is every read of the bindings: deterministic, unlike time.
    let reads = 0;
    const counted = (value: object) =>
      new Proxy(value, {
        get: (target, key, receiver) => {
          reads++;
          return Reflect.get(target, key, receiver);
        },
      });
    const wraps: Record<string, (inner: any, i: number) => object> = {
      // A switch with only a default case.
      switch: (inner, i) =>
        counted({
          switch: counted({
            key: `options.k${i}`,
            cases: counted({ default: inner }),
          }),
        }),
      // A cond without an else, which may resolve to nothing.
      cond: (inner, i) =>
        // oxlint-disable-next-line unicorn/no-thenable -- `cond.then` binding
        counted({ cond: counted({ key: `options.k${i}`, then: inner }) }),
      first: (inner) => counted({ first: counted([inner]) }),
    };
    // A layout whose containers are `levels` nested bindings of one kind.
    const lint = (wrap: (inner: any, i: number) => object, levels: number) => {
      let containers: any = [{ playlist: 'p' }];
      for (let i = 0; i < levels; i++) containers = wrap(containers, i);
      reads = 0;
      const findings = lintTemplate({
        template: { type: 'layout', name: 'root', opts: { containers } },
      });
      return { findings, reads };
    };
    for (const kind of Object.keys(wraps)) {
      const small = lint(wraps[kind], 10);
      const big = lint(wraps[kind], 20);
      expect(small.findings, kind).to.deep.equal([]);
      expect(big.findings, kind).to.deep.equal([]);
      // Twice the nesting costs about twice the work, not four times.
      expect(big.reads, kind).to.be.below(3 * small.reads);
    }
  });

  it('resolves list item keys with index steps with work linear in the literal', () => {
    // Work is every read of the nested literal: deterministic, unlike time.
    let reads = 0;
    const counted = (value: object) =>
      new Proxy(value, {
        get: (target, key, receiver) => {
          reads++;
          return Reflect.get(target, key, receiver);
        },
      });
    // A layout whose list item reads `$.c[0]` `steps` times from a literal
    // item of 12 nested `{c: [...]}` objects.
    const lint = (steps: number) => {
      let item: any = counted({});
      for (let i = 0; i < 12; i++) item = counted({ c: counted([item]) });
      const key = '$' + '.c[0]'.repeat(steps);
      const containers = { list: { items: [item], item: { key } } };
      reads = 0;
      const findings = lintTemplate({
        template: { type: 'layout', name: 'root', opts: { containers } },
      });
      return { findings, reads };
    };
    const small = lint(2);
    const big = lint(8);
    expect(big.findings).to.deep.equal(small.findings);
    // Each step lists every nested literal once: four times the steps cost at
    // most about four times the work, not a power of the literal's size.
    expect(big.reads).to.be.below(4 * small.reads);
  });

  // Work is every proxy trap a template object hits: deterministic, unlike time.
  const trapCounter = () => {
    const counter = { reads: 0, counted: (value: object) => value };
    const count = () => counter.reads++;
    counter.counted = (value: object) =>
      new Proxy(value, {
        get: (target, key, receiver) => (
          count(),
          Reflect.get(target, key, receiver)
        ),
        has: (target, key) => (count(), Reflect.has(target, key)),
        ownKeys: (target) => (count(), Reflect.ownKeys(target)),
        getOwnPropertyDescriptor: (target, key) => (
          count(),
          Reflect.getOwnPropertyDescriptor(target, key)
        ),
      });
    return counter;
  };

  it('finds the switches of a list item once for all its literal elements', () => {
    const counter = trapCounter();
    // A list of `count` literal elements whose item switches on an element key
    // over 2000 cases.
    const lint = (count: number) => {
      const all: Record<string, string> = { default: '0' };
      for (let i = 0; i < 2000; i++) all[`c${i}`] = `${i}px`;
      const cases = counter.counted(all);
      const items = Array.from({ length: count }, () => ({ k: 'c1' }));
      const item = { switch: { key: '$.k', cases } };
      counter.reads = 0;
      const findings = lintTemplate({
        template: {
          type: 'group',
          name: 'root',
          style: { margin: { list: { items, item, join: ' ' } } },
          components: [],
        },
      });
      return { findings, reads: counter.reads };
    };
    const small = lint(50);
    const big = lint(200);
    expect(small.findings).to.deep.equal([]);
    expect(big.findings).to.deep.equal([]);
    // Four times the elements read the cases about as often, not four times.
    expect(big.reads).to.be.below(2 * small.reads);
  });

  it('bounds what switch cases read from many list elements by the render budget', function () {
    // Bounded by the work measure below; the timeout only stops a hang.
    this.timeout(30000);
    const counter = trapCounter();
    // Layout containers a list lists from `count` literal elements, through a
    // data switch whose `count` cases each read a key the elements lack.
    const lint = (count: number) => {
      const cases: Record<string, object> = { default: {} };
      for (let i = 0; i < count; i++) cases[`c${i}`] = { key: '$.missing' };
      const items = Array.from({ length: count }, () =>
        counter.counted({ rect: {} })
      );
      const containers = {
        list: { items, item: { switch: { key: 'options.s', cases } } },
      };
      counter.reads = 0;
      const findings = lintTemplate({
        template: { type: 'layout', name: 'root', opts: { containers } },
      });
      return { findings: project(findings), reads: counter.reads };
    };
    const small = lint(1000);
    const big = lint(2000);
    for (const { findings } of [small, big])
      expect(findings.filter((f) => f.rule !== 'template-size')).to.deep.equal([
        {
          severity: 'warning',
          rule: 'bindings-too-complex',
          path: '/template',
          node_name: null,
          params: { limit: TEMPLATE_LINT_RULES.limits.renderedBytes },
        },
      ]);
    // Past the budget the cases stop reading the elements: twice the cases
    // and elements cost about the same work, not four times it.
    expect(big.reads).to.be.below(1.5 * small.reads);
  });

  // Work is the budget the lint charges plus every element `concat` copies:
  // deterministic, unlike time.
  const copyingWork = (lint: () => any[]) => {
    const concat = Array.prototype.concat;
    let copied = 0;
    Array.prototype.concat = function (this: any[], ...parts: any[]) {
      copied += this.length;
      for (const part of parts) copied += Array.isArray(part) ? part.length : 1;
      return concat.apply(this, parts);
    };
    try {
      const findings = lint();
      return { findings: project(findings), work: lastLintWork() + copied };
    } finally {
      Array.prototype.concat = concat;
    }
  };

  it('lists many layout container entries with work linear in their count', () => {
    // Layout containers listed by a list of `count` literal items, then by a
    // data switch of `count` cases.
    const lint = (count: number) =>
      copyingWork(() => {
        const items = Array.from({ length: count }, () => ({}));
        const cases: Record<string, object[]> = { default: [] };
        for (let i = 0; i < count; i++) cases[`c${i}`] = [{}];
        return lintTemplate({
          template: {
            type: 'group',
            name: 'root',
            components: [
              {
                type: 'layout',
                name: 'a',
                opts: { containers: { list: { items } } },
              },
              {
                type: 'layout',
                name: 'b',
                opts: { containers: { switch: { key: 'options.s', cases } } },
              },
            ],
          },
        });
      });
    const small = lint(2000);
    const big = lint(8000);
    expect(small.findings).to.deep.equal([]);
    expect(big.findings).to.deep.equal([]);
    // Four times the entries cost about four times the work, not sixteen.
    expect(big.work).to.be.below(6 * small.work);
  });

  it('merges the case labels of many switches on one key with linear work', () => {
    // A margin joining `count` switches on one key, each with its own labels.
    const lint = (count: number) =>
      copyingWork(() => {
        const concat = Array.from({ length: count }, (_, i) => ({
          switch: {
            key: 'options.s',
            cases: { [`a${i}`]: '1px', [`b${i}`]: '2px', default: '0' },
          },
        }));
        return lintTemplate({
          template: {
            type: 'group',
            name: 'root',
            style: { margin: { concat } },
            components: [],
          },
        });
      });
    const small = lint(1000);
    const big = lint(4000);
    // Their combinations are too many to render, which the lint reports.
    for (const { findings } of [small, big])
      expect(findings.filter((f) => f.rule !== 'template-size')).to.deep.equal([
        {
          severity: 'warning',
          rule: 'bindings-too-complex',
          path: '/template',
          node_name: null,
          params: { limit: TEMPLATE_LINT_RULES.limits.renderedBytes },
        },
      ]);
    // Four times the switches cost about four times the work, not sixteen.
    expect(big.work).to.be.below(6 * small.work);
  });

  it('looks up many data keys in the data schema with linear work', () => {
    // Work is the budget the lint charges plus every element `indexOf` scans.
    const lint = (count: number) => {
      const keys = Array.from({ length: count }, (_, i) => `k${i}`);
      const filter: Record<string, string> = {};
      const schema: Record<string, string> = {};
      for (const key of keys) {
        filter[`data.${key}`] = 'x';
        schema[key] = 'string';
      }
      const indexOf = Array.prototype.indexOf;
      let scanned = 0;
      Array.prototype.indexOf = function (this: any[], ...args: any[]) {
        scanned += this.length;
        return indexOf.apply(this, args as [any, number?]);
      };
      try {
        const findings = lintTemplate({
          template: { type: 'group', name: 'root', filter, components: [] },
          data_schema: schema,
        });
        return { findings: project(findings), work: lastLintWork() + scanned };
      } finally {
        Array.prototype.indexOf = indexOf;
      }
    };
    const small = lint(1000);
    const big = lint(8000);
    expect(small.findings).to.deep.equal([]);
    expect(big.findings).to.deep.equal([]);
    // Eight times the keys cost about eight times the work, not sixty-four.
    expect(big.work).to.be.below(10 * small.work);
  });

  it('still checks the bindings of layout entries past the outcome budget', () => {
    // A layout whose 400 switch cases each read 400 list elements uses up the
    // outcome budget before the next layout is checked.
    const cases: Record<string, object> = { default: {} };
    for (let i = 0; i < 400; i++) cases[`c${i}`] = { key: '$.x' };
    const items = Array.from({ length: 400 }, () => ({ x: { rect: {} } }));
    const heavy = {
      type: 'layout',
      name: 'heavy',
      opts: {
        containers: {
          list: { items, item: { switch: { key: 'options.s', cases } } },
        },
      },
    };
    const bad = {
      type: 'layout',
      name: 'bad',
      opts: {
        containers: {
          switch: {
            key: 'options.mode',
            cases: { default: [{ playlist: { cond: { eq: 1 } } }] },
          },
        },
      },
    };
    const findings = project(
      lintTemplate({
        template: {
          type: 'group',
          name: 'root',
          components: [heavy, bad],
        },
      })
    );
    expect(
      findings.map(({ severity, rule }) => `${severity} ${rule}`)
    ).to.deep.equal([
      'warning bindings-too-complex',
      'error malformed-binding',
    ]);
    expect(findings[1].path).to.equal(
      '/template/components/1/opts/containers/switch/cases/default/0/playlist/cond'
    );
  });

  it('reports the css of layout entries alike wherever the outcome budget ran out', () => {
    // As above, `heavy` uses up the outcome budget. `read` lists its container
    // from a list element, which only a walk within the budget reads; `plain`
    // lists a literal one.
    const cases: Record<string, object> = { default: {} };
    for (let i = 0; i < 400; i++) cases[`c${i}`] = { key: '$.x' };
    const items = Array.from({ length: 400 }, () => ({ x: { rect: {} } }));
    const layout = (name: string, containers: object) => ({
      type: 'layout',
      name,
      opts: { containers },
    });
    const heavy = layout('heavy', {
      list: { items, item: { switch: { key: 'options.s', cases } } },
    });
    const grid = { style: { display: 'grid' } };
    const read = layout('read', {
      list: { items: [grid], item: { key: '$' } },
    });
    const plain = layout('plain', [grid]);
    for (const components of [
      [heavy, read, plain],
      [read, plain, heavy],
    ])
      expect(
        lintTemplate({
          template: { type: 'group', name: 'root', components },
        }).map(
          ({ severity, rule, node_name }) => `${severity} ${rule} ${node_name}`
        )
      ).to.deep.equal([
        'warning bindings-too-complex null',
        'error css-unsupported plain',
      ]);
  });

  it('keys with an index step only read what the steps after it reach', () => {
    const item = { style: { display: 'grid' }, c: [{ inner: {} }] };
    const layout = (key: string) => ({
      template: {
        type: 'layout',
        name: 'root',
        opts: { containers: { list: { items: [item], item: { key } } } },
      },
    });
    // `.inner` never reads the element's style, so it is not linted as one.
    expect(lintTemplate(layout('$.c[0].inner'))).to.deep.equal([]);
    expect(
      lintTemplate(layout('$.c[0]')).map(({ rule, path }) => [rule, path])
    ).to.deep.equal([
      [
        'css-unsupported',
        '/template/opts/containers/list/items/0/style/display',
      ],
    ]);
  });

  describe('nesting depth (same report as Castmill.Widgets.TemplateLint)', () => {
    const limit = TEMPLATE_LINT_RULES.limits.templateDepth;
    const nest = (levels: number, wrap: (v: any) => any, inner: any) => {
      let value = inner;
      for (let i = 0; i < levels; i++) value = wrap(value);
      return value;
    };
    const depthFinding = (depth: number) => ({
      severity: 'error',
      rule: 'template-depth',
      path: '/template',
      node_name: null,
      params: { depth, limit },
    });
    // Each builds a template `depth` levels deep: option values, style
    // bindings and group chains, all checked by recursion.
    const templates: Record<string, (depth: number) => any> = {
      'nested option values': (depth) => ({
        type: 'text',
        opts: { text: nest(depth - 2, (v) => [v], 'x') },
      }),
      'nested concat bindings': (depth) => ({
        type: 'text',
        opts: { text: 'x' },
        style: { width: nest((depth - 2) / 2, (v) => ({ concat: [v] }), 'px') },
      }),
      'nested style values': (depth) => ({
        type: 'text',
        opts: { text: 'x' },
        style: { width: nest(depth - 2, (v) => ({ a: v }), 'px') },
      }),
      'group chains': (depth) =>
        nest((depth - 2) / 2, (v) => ({ type: 'group', components: [v] }), {
          type: 'video',
          opts: { url: 'v.mp4' },
        }),
    };

    for (const [name, template] of Object.entries(templates)) {
      it(`checks ${name} up to the limit and reports deeper ones`, () => {
        const findings = (depth: number) =>
          project(lintTemplate({ template: template(depth) })).filter(
            (found) => found.rule === 'template-depth'
          );
        expect(findings(limit)).to.deep.equal([]);
        expect(findings(limit + 2)).to.deep.equal([depthFinding(limit + 2)]);
      });
    }

    it('reports chains far deeper than the call stack without throwing', () => {
      const chain = templates['group chains'];
      expect(project(lintTemplate({ template: chain(14002) }))).to.deep.equal([
        depthFinding(14002),
      ]);
      // JSON.stringify overflows here too: count the bytes per group.
      const group = '{"type":"group","components":[]}'.length;
      const video = '{"type":"video","opts":{"url":"v.mp4"}}'.length;
      const bytes = 20000 * group + video;
      expect(project(lintTemplate({ template: chain(40002) }))).to.deep.equal([
        depthFinding(40002),
        {
          severity: 'warning',
          rule: 'template-size',
          path: '/template',
          node_name: null,
          params: { bytes, limit: TEMPLATE_LINT_RULES.limits.templateBytes },
        },
      ]);
    });
  });

  it('warns, without blocking, on a product too large to check instead of building it', function () {
    // Bounded by the work measure below; the timeout only stops a hang.
    this.timeout(30000);
    // 64 x n x n x n concatenations if each part were fully expanded. Work is
    // the bytes charged to the render budgets: deterministic, unlike time.
    const cases = (count: number) => {
      const all: Record<string, string> = { default: ' 0em' };
      for (let i = 0; i < count; i++) all[`c${i}`] = ` ${i}em`;
      return all;
    };
    const lint = (n: number) => {
      const concat = [64, n, n, n].map((count, i) => ({
        switch: { key: `options.s${i}`, cases: cases(count) },
      }));
      const findings = lintTemplate({
        template: {
          type: 'group',
          name: 'root',
          style: { margin: { concat: [...concat, ' #abcdef12'] } },
          components: [],
        },
      });
      return { findings, work: lastLintWork() };
    };
    const small = lint(200);
    const big = lint(2000);
    for (const { findings } of [small, big])
      expect(
        project(findings.filter((f) => f.rule !== 'template-size'))
      ).to.deep.equal([
        {
          severity: 'warning',
          rule: 'bindings-too-complex',
          path: '/template',
          node_name: null,
          params: { limit: TEMPLATE_LINT_RULES.limits.renderedBytes },
        },
      ]);
    // Rendering stops at the budget, whatever the number of cases: never the
    // product the cases would expand to, nor a budget charged over and over.
    for (const { work } of [small, big])
      expect(work).to.be.below(2 * TEMPLATE_LINT_RULES.limits.renderedBytes);
  });

  it('describes findings in English', () => {
    const [finding] = lintTemplate({ template: { type: 'marquee' } });
    expect(describeLintFinding(finding)).to.equal(
      '/template: Unknown component type marquee: the player cannot render this template.'
    );
  });

  it('passes the weather template with no errors', () => {
    const findings = lintTemplate({
      template: fixture('weather-template.json'),
    });
    expect(findings.filter((f) => f.severity === 'error')).to.deep.equal([]);
  });

  it('is not part of the main player entry that devices bundle', () => {
    expect(player).not.to.have.property('lintTemplate');
    expect(player).not.to.have.property('TEMPLATE_LINT_RULES');
  });
});
