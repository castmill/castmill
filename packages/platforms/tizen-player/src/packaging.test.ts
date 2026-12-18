import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { version } from '../package.json';

const root = resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const { ssspConfig, WIDGET_NAME } = require('../scripts/sssp-config.cjs') as {
  ssspConfig(version: string, size: number): string;
  WIDGET_NAME: string;
};

describe('Tizen packaging', () => {
  const config = readFileSync(resolve(root, 'public/config.xml'), 'utf8');

  it('keeps the widget version in sync with package.json', () => {
    expect(/<widget\b[^>]*\bversion="([^"]+)"/.exec(config)?.[1]).toBe(version);
  });

  it('requests the Samsung privileges the player uses', () => {
    for (const privilege of [
      'http://tizen.org/privilege/internet',
      'http://tizen.org/privilege/download',
      'http://tizen.org/privilege/filesystem.write',
      'http://developer.samsung.com/privilege/b2bcontrol',
      'http://developer.samsung.com/privilege/productinfo',
      'http://developer.samsung.com/privilege/network.public',
    ]) {
      expect(config).toContain(`<tizen:privilege name="${privilege}"/>`);
    }
    expect(config).toContain(`<name>${WIDGET_NAME}</name>`);
  });

  it('writes the SSSP URL Launcher descriptor', () => {
    expect(ssspConfig('1.2.3', 4096)).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<widget>',
        '  <ver>1.2.3</ver>',
        '  <size>4096</size>',
        `  <widgetname>${WIDGET_NAME}</widgetname>`,
        '  <webtype>tizen</webtype>',
        '</widget>',
        '',
      ].join('\n')
    );
    expect(() => ssspConfig('1.2', 1)).toThrow('Invalid widget version');
  });
});
