'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const COMPONENT = path.resolve(__dirname, '..', '..', '..');

function npmCli() {
  const candidates = [process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  const found = candidates.find(file => file && /npm-cli\.js$/.test(file) && fs.existsSync(file));
  assert.ok(found, `npm-cli.js beside ${process.execPath} is required to list the package (${candidates.join(', ')})`);
  return found;
}

test('the npm package carries no oracle fixture or test file', t => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-npm-pack-'));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const done = spawnSync(process.execPath, [npmCli(), 'pack', '--dry-run', '--json', '--ignore-scripts', '--offline'],
    { cwd: COMPONENT, encoding: 'utf8', env: { ...process.env, npm_config_cache: cache, npm_config_loglevel: 'silent' } });
  assert.equal(done.status, 0, done.stderr);
  const parsed = JSON.parse(done.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed?.stackbite;
  assert.ok(entry && Array.isArray(entry.files));
  const listed = entry.files.map(file => file.path);
  assert.ok(listed.includes('packaging/npm/bin/stackbite.js'), JSON.stringify(listed));
  const leaked = listed.filter(file => file.startsWith('tests/') || file.startsWith('packaging/npm/test/')
    || file.startsWith('scripts/') || /python-oracle|oracle|\.py$/.test(file));
  assert.deepEqual(leaked, []);
});
