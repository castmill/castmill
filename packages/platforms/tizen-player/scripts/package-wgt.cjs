#!/usr/bin/env node
// Packages dist/ into a signed Tizen widget (build/CastmillPlayer.wgt) with
// the Tizen Studio CLI and writes the sssp_config.xml that the SSSP URL
// Launcher reads next to it. TIZEN_SECURITY_PROFILE names the Tizen Studio
// certificate profile (a Samsung distributor certificate for signage).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { writeSsspConfig, WIDGET_NAME } = require('./sssp-config.cjs');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const build = path.join(root, 'build');
const { version } = require(path.join(root, 'package.json'));

function fail(message) {
  console.error(`package-wgt: ${message}`);
  process.exit(1);
}

const configPath = path.join(dist, 'config.xml');
if (!fs.existsSync(configPath))
  fail('dist/config.xml is missing; run yarn build');
const configVersion = /<widget\b[^>]*\bversion="([^"]+)"/.exec(
  fs.readFileSync(configPath, 'utf8')
)?.[1];
if (configVersion !== version) {
  fail(`config.xml version ${configVersion} does not match ${version}`);
}
const profile = process.env.TIZEN_SECURITY_PROFILE;
if (!profile) fail('set TIZEN_SECURITY_PROFILE to a Tizen Studio profile');

fs.mkdirSync(build, { recursive: true });
execFileSync(
  process.env.TIZEN_CLI || 'tizen',
  ['package', '-t', 'wgt', '-s', profile, '-o', build, '--', dist],
  { stdio: 'inherit' }
);
const produced = fs
  .readdirSync(build)
  .filter((name) => name.endsWith('.wgt') && name !== `${WIDGET_NAME}.wgt`);
for (const name of produced) {
  fs.renameSync(path.join(build, name), path.join(build, `${WIDGET_NAME}.wgt`));
}
writeSsspConfig(path.join(build, `${WIDGET_NAME}.wgt`), version);
