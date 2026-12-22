'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const common = require('../lib/common');
const reads = [], hashed = [];
const originalRead = common.readSmall, originalHash = common.hashFile, originalHashSync = common.hashFileSync;
common.readSmall = (file, ...rest) => { reads.push(path.resolve(file)); return originalRead(file, ...rest); };
common.hashFile = (file, ...rest) => { hashed.push(path.resolve(file)); return originalHash(file, ...rest); };
common.hashFileSync = (file, ...rest) => { hashed.push(path.resolve(file)); return originalHashSync(file, ...rest); };
const { main } = require('./fixtures').bootstrap;
const { fixture, publishFixture, area: makeArea, installImage, writeLocator: makeLocator } = require('./fixtures');

const platform = process.platform;
const ID = 'd'.repeat(32);

const area = t => makeArea(t, 'sbws-');
const writeLocator = (root, home, state) => makeLocator(root, home, state, ID);
function options(c, value, counter, extra = {}) {
  return { manifest: value.manifest, platform, arch: platform === 'darwin' ? 'arm64' : 'x64', environment: c.environment, progress: () => {},
    stdout: { write: () => {} }, stderr: { write: () => {} },
    downloadImpl: async (spec, archive) => { counter.downloads++; await fs.writeFile(archive, value.bytes, { flag: 'wx' }); },
    spawnImpl: (executable, argv) => {
      const child = new EventEmitter();
      (argv[0] === '--record-install' ? counter.maintenance : counter.launches).push({ executable, argv });
      process.nextTick(() => child.emit('exit', 0, null));
      return child;
    }, ...extra };
}
const pinned = value => Object.keys(value.files).filter(name => !['SHA256SUMS.json', 'SHA256SUMS'].includes(name));
async function warmRun(c, value, counter) {
  reads.length = 0; hashed.length = 0;
  assert.deepEqual(await main(['room', 'list'], options(c, value, counter)), { code: 0, signal: null });
  return { reads: [...reads], hashed: [...hashed] };
}

test('a warm app/ runtime start shares one locator read per decision and still hashes every pinned member', async t => {
  const c = await area(t), value = fixture(platform), counter = { downloads: 0, maintenance: [], launches: [] };
  await main(['room', 'list'], options(c, value, counter, { publishImpl: publishFixture }));
  assert.equal(counter.downloads, 1);
  const [name] = await fs.readdir(c.app);
  const target = path.join(c.app, name), locator = await writeLocator(c.root, target, path.join(c.directory, 'state'));
  const real = await fs.realpath(target);
  for (let run = 0; run < 2; run++) {
    const observed = await warmRun(c, value, counter);
    assert.equal(observed.reads.filter(file => file === locator).length, 3);
    assert.deepEqual(observed.hashed.map(file => path.relative(real, file).split(path.sep).join('/')).sort(),
      pinned(value).sort());
  }
  assert.equal(counter.downloads, 1);
  assert.deepEqual(counter.maintenance, []);
  assert.equal(counter.launches.length, 3);
});

test('a cached package asks its verified engine to align an older profile command', async t => {
  const c = await area(t), value = fixture(platform);
  const counter = { downloads: 0, maintenance: [], launches: [] };
  await main(['room', 'list'], options(c, value, counter, { publishImpl: publishFixture }));
  const [name] = await fs.readdir(c.app);
  const target = path.join(c.app, name), state = path.join(c.directory, 'state');
  const locator = await writeLocator(c.root, target, state);
  const old = path.join(c.app, 'old');
  await fs.mkdir(old);
  await fs.writeFile(path.join(old, 'portable.json'), JSON.stringify({ version: '0.6.0' }));
  const windows = platform === 'win32';
  const shim = path.join(c.environment.HOME, '.local/bin', windows ? 'stackbite.cmd' : 'stackbite');
  await fs.mkdir(path.dirname(shim), { recursive: true });
  const launcher = home => windows
    ? '@echo off\r\nrem Stackbite managed launcher\r\nsetlocal\r\nset "STACKBITE_HOME=' + home + '"\r\n'
      + 'set "STACKBITE_STATE_DIR=' + state + '"\r\n"' + path.join(home, 'stackbite.exe') + '" %*\r\nexit /b %errorlevel%\r\n'
    : '#!/bin/sh\n# Stackbite managed launcher\nif [ -z "$' + '{STACKBITE_STATE_DIR:-}" ]; then\n'
      + "  STACKBITE_STATE_DIR='" + state + "'\n  export STACKBITE_STATE_DIR\nfi\nexec '"
      + path.join(home, 'stackbite') + "' \"$@\"\n";
  await fs.writeFile(shim, launcher(old), { mode: 0o755 });
  const seen = [];
  const config = options(c, value, counter, {
    downloadImpl: () => assert.fail('cached startup downloaded'),
    spawnImpl(executable, argv, childOptions) {
      const child = new EventEmitter();
      seen.push(argv);
      setImmediate(async () => {
        try {
          assert.equal(executable, path.join(target, windows ? 'stackbite.exe' : 'stackbite'));
          if (argv[0] === '--record-install') {
            assert.equal(childOptions.env.STACKBITE_HOME, target);
            await fs.writeFile(shim, launcher(target));
          }
          child.emit('exit', 0, null);
        } catch (error) { child.emit('error', error); }
      });
      return child;
    },
  });
  await main(['setup', '--check'], config);
  assert.deepEqual(seen, []);
  assert.equal(await fs.readFile(shim, 'utf8'), launcher(old));
  assert.deepEqual(await main(['room', 'list'], config), { code: 0, signal: null });
  assert.deepEqual(seen, [['--record-install', target, '-', 'reconcile'], ['room', 'list']]);
  assert.equal(await fs.readFile(shim, 'utf8'), launcher(target));
  assert.equal(JSON.parse(await fs.readFile(locator, 'utf8')).installation_id, ID);
});

test('a warm locator-selected home reads its selection once and still refuses damage', async t => {
  const c = await area(t), value = fixture(platform), counter = { downloads: 0, maintenance: [], launches: [] };
  const home = await installImage(value, path.join(c.directory, 'portable', 'stackbite'));
  const locator = await writeLocator(c.root, home, path.join(c.directory, 'state'));
  const real = await fs.realpath(home);
  const observed = await warmRun(c, value, counter);
  assert.equal(observed.reads.filter(file => file === locator).length, 4);
  assert.deepEqual(observed.hashed.map(file => path.relative(real, file).split(path.sep).join('/')).sort(),
    pinned(value).sort());
  assert.deepEqual(counter.launches.map(launch => launch.executable),
    [path.join(home, platform === 'win32' ? 'stackbite.exe' : 'stackbite')]);
  await fs.writeFile(path.join(home, 'runtime', 'owned.txt'), 'changed');
  await assert.rejects(main(['room', 'list'], options(c, value, counter)), /SHA-256 mismatch: runtime\/owned.txt/);
  assert.equal(counter.downloads, 0);
  assert.deepEqual(counter.maintenance, []);
  assert.equal(counter.launches.length, 1);
});

test('read-only commands publish nothing over a warm runtime and leave no preparation', async t => {
  const c = await area(t), value = fixture(platform), counter = { downloads: 0, maintenance: [], launches: [] };
  await main(['room', 'list'], options(c, value, counter, { publishImpl: publishFixture }));
  const [name] = await fs.readdir(c.app);
  const old = path.join(c.app, 'old');
  await fs.mkdir(old);
  await fs.writeFile(path.join(old, 'portable.json'), JSON.stringify({ version: '0.6.0' }));
  const locator = await writeLocator(c.root, old, path.join(c.directory, 'state')), before = await fs.readFile(locator);
  await fs.rm(path.join(c.root, '.stackbite-update'), { recursive: true });
  const readOnly = [['--version'], ['--status'], ['--help'], ['-h'], ['--state-path'], ['--json', '--status']];
  for (const argv of readOnly) await main(argv, options(c, value, counter));
  assert.deepEqual(counter.launches.slice(1).map(launch => launch.argv), readOnly);
  assert.deepEqual(counter.maintenance, []);
  assert.deepEqual(await fs.readFile(locator), before);
  await assert.rejects(fs.lstat(path.join(c.root, '.stackbite-update')), { code: 'ENOENT' });
  const target = path.join(c.app, name);
  for (const argv of [['room', '--status'], ['--port', '1']]) await main(argv, options(c, value, counter));
  assert.deepEqual(counter.maintenance.map(item => item.argv), Array(2).fill(['--record-install', target, '-', target, 'cache']));
});
