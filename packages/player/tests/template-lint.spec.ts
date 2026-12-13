import { expect } from 'chai';
import { describe, it } from 'mocha';
// @ts-ignore Node built-ins have no type declarations in this package.
import { readFileSync } from 'fs';

import {
  describeLintFinding,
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
      // template-size needs a 240 KB template, see the test below.
      const rules = Object.keys(TEMPLATE_LINT_RULES.rules).filter(
        (rule) => rule !== 'template-size'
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

  it('warns, without blocking, on a product too large to check instead of building it', function () {
    // 64 x 20,000 x 20,000 x 20,000 concatenations if each part were fully expanded.
    this.timeout(15000);
    const cases = (count: number) => {
      const all: Record<string, string> = { default: ' 0em' };
      for (let i = 0; i < count; i++) all[`c${i}`] = ` ${i}em`;
      return all;
    };
    const concat = [64, 20000, 20000, 20000].map((count, i) => ({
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
    expect(
      project(findings.filter((f) => f.rule !== 'template-size'))
    ).to.deep.equal([
      {
        severity: 'warning',
        rule: 'bindings-too-complex',
        path: '/template',
        node_name: null,
        params: { limit: 1000000 },
      },
    ]);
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
