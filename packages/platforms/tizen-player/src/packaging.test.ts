import { describe, expect, it } from 'vitest';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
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

  it.each(['single', 'none', 'multiple'])(
    'packages only this invocation’s widget (%s)',
    (mode) => {
      const fixture = mkdtempSync(resolve(tmpdir(), 'tizen-package-test-'));
      try {
        mkdirSync(resolve(fixture, 'scripts'));
        mkdirSync(resolve(fixture, 'dist'));
        mkdirSync(resolve(fixture, 'build'));
        for (const script of ['package-wgt.cjs', 'sssp-config.cjs']) {
          copyFileSync(
            resolve(root, 'scripts', script),
            resolve(fixture, 'scripts', script)
          );
        }
        writeFileSync(
          resolve(fixture, 'package.json'),
          JSON.stringify({ version })
        );
        writeFileSync(resolve(fixture, 'dist/config.xml'), config);
        writeFileSync(resolve(fixture, 'build/older.wgt'), 'stale');
        writeFileSync(resolve(fixture, 'build/CastmillPlayer.wgt'), 'previous');
        const cli = resolve(fixture, 'tizen-cli');
        writeFileSync(
          cli,
          `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const output = process.argv[process.argv.indexOf('-o') + 1];
fs.writeFileSync(${JSON.stringify(resolve(fixture, 'output-path'))}, output);
if (process.env.MODE !== 'none') fs.writeFileSync(path.join(output, 'new.wgt'), 'new widget');
if (process.env.MODE === 'multiple') fs.writeFileSync(path.join(output, 'extra.wgt'), 'extra');
`
        );
        chmodSync(cli, 0o755);
        const result = spawnSync(
          process.execPath,
          [resolve(fixture, 'scripts/package-wgt.cjs')],
          {
            env: {
              ...process.env,
              TIZEN_CLI: cli,
              TIZEN_SECURITY_PROFILE: 'test',
              MODE: mode,
            },
          }
        );
        const output = readFileSync(resolve(fixture, 'output-path'), 'utf8');
        expect(() => readFileSync(resolve(output, 'new.wgt'))).toThrow();
        expect(result.status).toBe(mode === 'single' ? 0 : 1);
        expect(
          readFileSync(resolve(fixture, 'build/CastmillPlayer.wgt'), 'utf8')
        ).toBe(mode === 'single' ? 'new widget' : 'previous');
        if (mode === 'single') {
          expect(
            readFileSync(resolve(fixture, 'build/sssp_config.xml'), 'utf8')
          ).toBe(ssspConfig(version, 10));
        }
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    }
  );
});
