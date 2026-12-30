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
const { extractArchive } = require('../lib/archive');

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
const below = (root, files) => files.filter(file => common.inside(root, file)).map(file => path.relative(root, file).split(path.sep).join('/')).sort();
const offline = () => { throw new Error('offline'); };
async function warmRun(c, value, counter) {
  reads.length = 0; hashed.length = 0;
  assert.deepEqual(await main(['room', 'list'], options(c, value, counter)), { code: 0, signal: null });
  return { reads: [...reads], hashed: [...hashed] };
}

test('a warm app/ runtime start shares one locator read per decision and checks only the pinned documents and its entry', async t => {
  const c = await area(t), value = fixture(platform), counter = { downloads: 0, maintenance: [], launches: [] };
  await main(['room', 'list'], options(c, value, counter, { publishImpl: publishFixture }));
  assert.equal(counter.downloads, 1);
  const [name] = await fs.readdir(c.app);
  const target = path.join(c.app, name), locator = await writeLocator(c.root, target, path.join(c.directory, 'state'));
  const real = await fs.realpath(target);
  for (let run = 0; run < 2; run++) {
    const observed = await warmRun(c, value, counter);
    assert.equal(observed.reads.filter(file => file === locator).length, 1);
    assert.deepEqual(observed.hashed, [path.join(real, value.image)]);
    assert.deepEqual([...new Set(below(real, observed.reads))], ['SHA256SUMS.json', 'portable.json']);
  }
  assert.equal(counter.downloads, 1);
  assert.deepEqual(counter.maintenance, []);
  assert.equal(counter.launches.length, 3);
});

test('a warm start never runs an altered entry or an entry behind altered pinned documents', async t => {
  for (const [name, refusal] of [['entry', /Release file SHA-256 mismatch: stackbite/], ['SHA256SUMS.json', /offline/], ['portable.json', /offline/],
    ...(platform === 'win32' ? [] : [['link', /missing or a link/]])]) {
    const c = await area(t), value = fixture(platform), counter = { downloads: 0, maintenance: [], launches: [] };
    await main(['room', 'list'], options(c, value, counter, { publishImpl: publishFixture }));
    const home = path.join(c.app, (await fs.readdir(c.app))[0]);
    const file = path.join(home, value.files[name] ? name : value.image);
    if (name === 'link') {
      await fs.rename(file, path.join(c.directory, 'moved'));
      await fs.symlink(path.join(c.directory, 'moved'), file);
    } else await fs.appendFile(file, ' ');
    // An altered document is no longer this pin's runtime: the pinned release is fetched beside it instead.
    await assert.rejects(main(['room', 'list'], options(c, value, counter, { downloadImpl: offline })), refusal, name);
    assert.equal(counter.launches.length, 1, name);
    assert.deepEqual(counter.maintenance, [], name);
  }
});

test('a cold install hashes every pinned member once before publication and only the entry after it', async t => {
  const c = await area(t), value = fixture(platform), counter = { downloads: 0, maintenance: [], launches: [] };
  hashed.length = 0;
  await main(['room', 'list'], options(c, value, counter, { publishImpl: publishFixture }));
  const app = await fs.realpath(c.app), staged = hashed.filter(file => file.includes(path.join('extract', value.root) + path.sep));
  assert.deepEqual(staged.map(file => file.split(path.join('extract', value.root) + path.sep)[1].split(path.sep).join('/')).sort(), pinned(value).sort());
  assert.deepEqual(below(app, hashed), [`${(await fs.readdir(app))[0]}/${value.image}`]);
  for (const name of [...pinned(value), 'SHA256SUMS.json']) {
    const bad = await area(t);
    await assert.rejects(main(['room', 'list'], options(bad, value, counter, { publishImpl: () => assert.fail('altered payload published'),
      extractImpl: async (archive, destination, spec) => {
        await extractArchive(archive, destination, spec);
        await fs.appendFile(path.join(destination, spec.root, name), ' ');
      } })), /SHA-256 mismatch/, name);
    await assert.rejects(fs.lstat(bad.app), { code: 'ENOENT' });
  }
  assert.equal(counter.launches.length, 1);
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

test('a warm locator-selected home checks its entry; setup --check still finds damage in any file', async t => {
  const c = await area(t), value = fixture(platform), counter = { downloads: 0, maintenance: [], launches: [] };
  const home = await installImage(value, path.join(c.directory, 'portable', 'stackbite'));
  const locator = await writeLocator(c.root, home, path.join(c.directory, 'state'));
  const real = await fs.realpath(home);
  const observed = await warmRun(c, value, counter);
  assert.equal(observed.reads.filter(file => file === locator).length, 2);
  assert.deepEqual(observed.hashed, [path.join(real, value.image)]);
  assert.deepEqual(counter.launches.map(launch => launch.executable),
    [path.join(home, platform === 'win32' ? 'stackbite.exe' : 'stackbite')]);
  await fs.writeFile(path.join(home, 'runtime', 'owned.txt'), 'changed');
  await assert.rejects(main(['setup', '--check'], options(c, value, counter)), /SHA-256 mismatch: runtime\/owned.txt/);
  await fs.appendFile(path.join(home, value.image), 'changed');
  await assert.rejects(main(['room', 'list'], options(c, value, counter)), /SHA-256 mismatch: stackbite/);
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
