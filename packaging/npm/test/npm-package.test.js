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
  assert.ok(listed.includes('packaging/npm/bin/stackbite-room.js'), JSON.stringify(listed));
  const leaked = listed.filter(file => file.startsWith('tests/') || file.startsWith('packaging/npm/test/')
    || file.startsWith('scripts/') || /python-oracle|oracle|\.py$/.test(file));
  assert.deepEqual(leaked, []);
});

test('a global install places both commands and stackbite-room adds agent once', t => {
  const area = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-npm-global-'));
  t.after(() => fs.rmSync(area, { recursive: true, force: true }));
  const windows = process.platform === 'win32', prefix = path.join(area, 'prefix with 공백');
  const env = { ...process.env, npm_config_cache: path.join(area, 'cache'), npm_config_loglevel: 'silent' };
  const npm = (...args) => {
    const done = spawnSync(process.execPath, [npmCli(), ...args, '--ignore-scripts', '--offline'], { cwd: COMPONENT, encoding: 'utf8', env });
    assert.equal(done.status, 0, done.stderr);
  };
  fs.mkdirSync(prefix);
  npm('pack', '--pack-destination', area);
  npm('install', '--global', '--prefix', prefix, path.join(area, fs.readdirSync(area).find(name => name.endsWith('.tgz'))));
  const bin = windows ? prefix : path.join(prefix, 'bin');
  const shims = ['stackbite', 'stackbite-room'].flatMap(name => (windows ? ['', '.cmd', '.ps1'] : ['']).map(suffix => path.join(bin, name + suffix)));
  for (const shim of shims) assert.ok(fs.existsSync(shim), shim);
  const root = path.join(prefix, windows ? 'node_modules' : 'lib/node_modules', 'stackbite');
  const bootstrap = path.join(root, 'packaging/npm/lib/bootstrap.js');
  fs.writeFileSync(bootstrap, 'exports.main = async argv => { console.log(JSON.stringify(argv)); return { code: 7, signal: null }; };');
  const words = ['send', '두 단어', 'x'.repeat(4000)];
  for (const [name, expected] of [['stackbite', words], ['stackbite-room', ['agent', ...words]]]) {
    const [command, before] = windows
      ? ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(bin, name + '.ps1')]] : [path.join(bin, name), []];
    const run = spawnSync(command, [...before, ...words], { encoding: 'utf8', env });
    assert.equal(run.status, 7, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), expected);
  }
  npm('uninstall', '--global', '--prefix', prefix, 'stackbite');
  for (const item of [...shims, root]) assert.equal(fs.existsSync(item), false, item);
});
