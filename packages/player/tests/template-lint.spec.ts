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
