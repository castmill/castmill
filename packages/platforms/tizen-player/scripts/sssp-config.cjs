#!/usr/bin/env node
// Writes sssp_config.xml next to a Tizen widget. The SSSP URL Launcher reads
// it from the configured folder and installs `{widgetname}.wgt` from the same
// folder when <ver> changes.
const fs = require('node:fs');
const path = require('node:path');

const WIDGET_NAME = 'CastmillPlayer';

function ssspConfig(version, size) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid widget version: ${version}`);
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<widget>',
    `  <ver>${version}</ver>`,
    `  <size>${size}</size>`,
    `  <widgetname>${WIDGET_NAME}</widgetname>`,
    '  <webtype>tizen</webtype>',
    '</widget>',
    '',
  ].join('\n');
}

function writeSsspConfig(wgtPath, version) {
  const { size } = fs.statSync(wgtPath);
  const output = path.join(path.dirname(wgtPath), 'sssp_config.xml');
  fs.writeFileSync(output, ssspConfig(version, size));
  console.log(`Wrote ${output} (version ${version}, ${size} bytes)`);
  return output;
}

module.exports = { ssspConfig, writeSsspConfig, WIDGET_NAME };

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const wgt = process.argv[2] || path.join(root, 'build', `${WIDGET_NAME}.wgt`);
  writeSsspConfig(wgt, require(path.join(root, 'package.json')).version);
}
