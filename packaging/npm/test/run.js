'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const files = fs.readdirSync(__dirname, { withFileTypes: true })
  .filter(file => file.isFile() && file.name.endsWith('.test.js'))
  .map(file => path.join(__dirname, file.name)).sort();
if (!files.length) {
  console.error('No *.test.js files in ' + __dirname);
  process.exit(1);
}
const child = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
