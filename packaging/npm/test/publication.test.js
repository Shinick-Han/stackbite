'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { main } = require('./fixtures').bootstrap;
const { fixture, publishFixture, owned: makeOwned } = require('./fixtures');

const owned = t => makeOwned(t, 'a4n-');
function settings(c, extra = {}) {
  return { manifest: c.value.manifest, platform: process.platform, arch: process.arch, cache: c.cache,
    environment: c.environment, progress: () => {}, ...extra };
}
function engineFixture(c, calls) {
  return (engine, args, config) => {
    calls.push({ engine, args, environment: config.env });
    const child = new EventEmitter();
    (async () => {
      if (args[0] !== '--record-install') return;
      const [, target, , source] = args;
      if (source) await publishFixture(source, target, null, { existing: false });
      const file = path.join(c.root, 'default-install.json');
      let saved;
      try { saved = JSON.parse(await fs.readFile(file, 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        saved = { home: target, state: c.environment.STACKBITE_STATE_DIR, installation_id: randomUUID().replaceAll('-', '') };
      }
      if (config.env.STACKBITE_NPM_REGISTRATION) saved.npm_registration = JSON.parse(config.env.STACKBITE_NPM_REGISTRATION);
      await fs.writeFile(file, JSON.stringify(saved));
    })().then(() => child.emit('exit', 0, null), error => child.emit('error', error));
    return child;
  };
}

async function globalPackage(c) {
  const prefix = path.join(c.area, 'prefix');
  const packageRoot = path.join(prefix, process.platform === 'win32' ? 'node_modules/stackbite' : 'lib/node_modules/stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'stackbite', bin: { stackbite: 'packaging/npm/bin/stackbite.js' } }));
  for (const relative of ['bin/stackbite.js', 'lib/bootstrap.js', 'lib/uninstall-registration.js']) {
    const destination = path.join(packageRoot, 'packaging/npm', relative);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(path.join(__dirname, '..', relative), destination);
  }
  const shim = path.join(prefix, process.platform === 'win32' ? 'stackbite.cmd' : 'bin/stackbite');
  await fs.mkdir(path.dirname(shim), { recursive: true });
  if (process.platform === 'win32') await fs.writeFile(shim, '@echo off\nnode "%~dp0node_modules\\stackbite\\packaging\\npm\\bin\\stackbite.js" %*\n');
  else await fs.symlink('../lib/node_modules/stackbite/packaging/npm/bin/stackbite.js', shim);
  const npmCli = path.join(c.area, 'inert-npm.js');
  await fs.writeFile(npmCli, '// fixture npm boundary only');
  const sentinel = path.join(prefix, 'foreign-sentinel');
  await fs.writeFile(sentinel, 'preserve');
  return { packageRoot, nodeExecutable: process.execPath, npmCli, shim, sentinel };
}

function removePackage(pkg) {
  const child = new EventEmitter();
  process.nextTick(async () => {
    try {
      await fs.rm(pkg.packageRoot, { recursive: true });
      await fs.unlink(pkg.shim);
      child.emit('exit', 0, null);
    } catch (error) { child.emit('error', error); }
  });
  return child;
}

async function absentProduct(c) {
  for (const location of [c.root, c.cache, c.environment.STACKBITE_STATE_DIR,
    path.join(c.environment.USERPROFILE, '.local/bin/.stackbite-update')]) {
    await assert.rejects(fs.lstat(location), { code: 'ENOENT' }, location);
  }
}

for (const localAppData of [true, false]) {
  test(`Windows default cache crosses actual setup/publication, warm start and no-runtime cleanup (LOCALAPPDATA=${localAppData})`,
    { skip: process.platform !== 'win32' }, async t => {
    const c = await owned(t), calls = [], stages = [];
    if (!localAppData) {
      delete c.environment.LOCALAPPDATA;
      c.root = path.join(c.environment.USERPROFILE, 'Stackbite');
      c.cache = path.join(c.environment.USERPROFILE, 'AppData/Local/Stackbite/cache');
      c.app = path.join(c.root, 'app');
    }
    c.environment.HOME = path.join(c.area, 'foreign-home');
    await fs.mkdir(c.environment.HOME);
    await fs.writeFile(path.join(c.environment.HOME, 'sentinel'), 'foreign home');
    const options = settings(c, { async downloadImpl(spec, archive) {
      stages.push(path.dirname(archive));
      await fs.writeFile(archive, c.value.bytes);
    }, spawnImpl: engineFixture(c, calls) });
    delete options.cache;
    assert.deepEqual(await main(['setup'], options), { code: 0, signal: null });
    const file = path.join(c.root, 'default-install.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(path.dirname(saved.home), c.app);
    assert.match(saved.installation_id, /^[a-f0-9]{32}$/);
    await main(['--status'], { ...options, downloadImpl: () => assert.fail('warm cache downloaded') });
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), saved);
    assert.equal(calls.filter(call => call.args[0] === '--record-install').length, 1);
    await fs.rm(c.root, { recursive: true });
    const prefix = path.join(c.area, 'prefix'), packageRoot = path.join(prefix, 'node_modules/stackbite');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
    const npmCli = path.join(c.area, 'inert-npm.js');
    await fs.writeFile(npmCli, `require('node:fs').rmSync(${JSON.stringify(packageRoot)}, {recursive:true});`);
    const cleanup = { ...options, packageRoot, nodeExecutable: process.execPath, npmCli };
    await assert.rejects(main(['setup'], { ...cleanup, downloadImpl: () => { throw Error('cancelled download'); } }), /cancelled download/);
    await assert.rejects(fs.lstat(c.root), { code: 'ENOENT' });
    assert.deepEqual(await main(['uninstall'], { ...cleanup, spawnImpl: spawn,
      downloadImpl: () => assert.fail('no-runtime uninstall downloaded') }), { code: 0, signal: null });
    for (const location of [c.root, c.cache, packageRoot, ...stages]) await assert.rejects(fs.lstat(location), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(c.environment.HOME, 'sentinel'), 'utf8'), 'foreign home');
  });
}

test('normal global npm setup persists the validated raw descriptor; spoofed env supplies no authority', async t => {
  const c = await owned(t), calls = [];
  const prefix = path.join(c.area, 'prefix');
  const packageRoot = path.join(prefix, process.platform === 'win32' ? 'node_modules/stackbite' : 'lib/node_modules/stackbite');
  const tools = path.join(c.area, 'tools');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.mkdir(tools);
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'stackbite' }));
  const nodeExecutable = path.join(tools, 'node'), npmCli = path.join(tools, 'npm-cli.js');
  await fs.writeFile(nodeExecutable, 'inert node identity');
  await fs.writeFile(npmCli, 'inert CLI identity');
  const options = settings(c, { packageRoot, nodeExecutable, npmCli,
    async downloadImpl(spec, archive) { await fs.writeFile(archive, c.value.bytes); }, spawnImpl: engineFixture(c, calls) });
  await main(['setup'], options);
  const locator = JSON.parse(await fs.readFile(path.join(c.root, 'default-install.json'), 'utf8'));
  assert.deepEqual(JSON.parse(calls[0].environment.STACKBITE_NPM_REGISTRATION), { root: packageRoot, prefix,
    node: await fs.realpath(nodeExecutable), cli: await fs.realpath(npmCli) });
  const nextNode = path.join(tools, 'next-node');
  await fs.writeFile(nextNode, 'another inert node identity');
  await main(['room', 'list'], { ...options, nodeExecutable: nextNode,
    environment: { ...c.environment, STACKBITE_STATE_DIR: path.join(c.area, 'temporary-state') } });
  const refreshed = JSON.parse(await fs.readFile(path.join(c.root, 'default-install.json'), 'utf8'));
  assert.deepEqual({ ...refreshed, npm_registration: locator.npm_registration }, locator);
  assert.equal(JSON.parse(calls.filter(call => call.args[0] === '--record-install').at(-1).environment.STACKBITE_NPM_REGISTRATION).node,
    await fs.realpath(nextNode));
  const other = await owned(t), otherCalls = [];
  other.environment.STACKBITE_NPM_REGISTRATION = JSON.stringify({ root: '/foreign', prefix: '/', node: '/foreign', cli: '/foreign' });
  await main(['setup'], settings(other, {
    async downloadImpl(spec, archive) { await fs.writeFile(archive, other.value.bytes); }, spawnImpl: engineFixture(other, otherCalls) }));
  assert.equal(otherCalls[0].environment.STACKBITE_NPM_REGISTRATION, undefined);
});

for (const kind of ['temporary-state', 'default-control', 'direct-home', 'cache-miss']) {
  test(`ordinary npm runtime preserves established selection (${kind})`, async t => {
    const c = await owned(t), calls = [];
    const options = settings(c, { async downloadImpl(spec, archive) { await fs.writeFile(archive, c.value.bytes); }, spawnImpl: engineFixture(c, calls) });
    await main(['setup'], options);
    const file = path.join(c.root, 'default-install.json');
    let prior = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args.slice(0, 3), ['--record-install', prior.home, '-']);
    assert.equal(calls[0].args.at(-1), 'cache');
    assert.deepEqual(await fs.readdir(c.app), [path.basename(prior.home)]);
    await assert.rejects(fs.lstat(c.cache), { code: 'ENOENT' });
    if (['direct-home', 'cache-miss'].includes(kind)) {
      const metadata = JSON.parse(await fs.readFile(path.join(prior.home, 'portable.json'), 'utf8'));
      const host = {
        'win32-x64': 'windows-x64', 'win32-arm64': 'windows-arm64',
        'linux-x64': 'linux-x86_64', 'linux-arm64': 'linux-arm64',
        'darwin-arm64': 'macos-arm64', 'darwin-x64': 'macos-x86_64',
      }[`${process.platform}-${process.arch}`];
      const name = process.platform === 'win32' ? `${metadata.version}-${metadata.commit.slice(0, 12)}`
        : `stackbite-${metadata.version}-${host}-${metadata.commit.slice(0, 12)}`;
      const home = path.join(c.root, 'app', name);
      await publishFixture(prior.home, home, null, { existing: false });
      prior = { ...prior, home };
      await fs.writeFile(file, JSON.stringify(prior));
    }
    const environment = { ...c.environment };
    if (kind === 'temporary-state') environment.STACKBITE_STATE_DIR = path.join(c.area, 'temporary-state');
    else if (kind !== 'cache-miss') delete environment.STACKBITE_STATE_DIR;
    const maintenanceBefore = calls.filter(call => call.args[0] === '--record-install').length;
    const next = fixture(process.platform, {}, { [process.platform === 'win32' ? 'install.ps1' : 'install.sh']: Buffer.from('# inert installer'),
      'runtime/next.txt': Buffer.from('separate pinned cache') }, process.arch);
    await main(['room', 'list'], { ...options, environment, ...(kind === 'cache-miss' ? { manifest: next.manifest } : {}),
      async downloadImpl(spec, archive) { assert.equal(kind, 'cache-miss'); await fs.writeFile(archive, next.bytes); } });
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), prior);
    assert.equal(calls.filter(call => call.args[0] === '--record-install').length - maintenanceBefore, kind === 'cache-miss' ? 1 : 0);
    assert.deepEqual(calls.at(-1).args, ['room', 'list']);
    assert.equal(calls.at(-1).environment.STACKBITE_STATE_DIR, environment.STACKBITE_STATE_DIR);
    if (kind === 'temporary-state') {
      await assert.rejects(fs.stat(environment.STACKBITE_STATE_DIR), { code: 'ENOENT' });
    }
  });
}

test('cancelled initial Node download releases preparation for full removal', async t => {
  const c = await owned(t), pkg = await globalPackage(c), stages = [];
  await assert.rejects(main(['setup'], settings(c, { ...pkg,
    async downloadImpl(spec, archive) { stages.push(path.dirname(archive)); throw new Error('cancelled download'); },
    spawnImpl: () => assert.fail('cancelled preparation launched') })), /cancelled download/);
  for (const stage of stages) await assert.rejects(fs.stat(stage), { code: 'ENOENT' });
  assert.deepEqual(await main(['uninstall'], settings(c, { ...pkg,
    downloadImpl: () => assert.fail('removal downloaded'), spawnImpl: () => removePackage(pkg) })), { code: 0, signal: null });
  await assert.rejects(fs.stat(path.join(c.root, '.stackbite-update')), { code: 'ENOENT' });
});

for (const legacy of [false, true]) for (const replacement of [false, true]) {
  test(`old Node staging cannot adopt a fully removed or replaced lifetime (legacy=${legacy}, replacement=${replacement})`, async t => {
    const c = await owned(t), initialCalls = [];
    const initial = settings(c, { async downloadImpl(spec, archive) { await fs.writeFile(archive, c.value.bytes); }, spawnImpl: engineFixture(c, initialCalls) });
    await main(['setup'], initial);
    const locator = path.join(c.root, 'default-install.json');
    if (legacy) {
      const value = JSON.parse(await fs.readFile(locator, 'utf8'));
      delete value.installation_id;
      await fs.writeFile(locator, JSON.stringify(value));
    }
    const next = fixture(process.platform, {}, { [process.platform === 'win32' ? 'install.ps1' : 'install.sh']: Buffer.from('# inert installer'),
      'runtime/next.txt': Buffer.from('a separate immutable candidate, same product build') }, process.arch);
    const stages = [], calls = [], preserved = {};
    await assert.rejects(main(['setup'], { ...initial, manifest: next.manifest,
      async downloadImpl(spec, archive) {
        stages.push(path.dirname(archive));
        await fs.writeFile(archive, next.bytes);
        await fs.rm(c.root, { recursive: true });
        if (replacement) {
          await main(['setup'], initial);
          preserved.locator = await fs.readFile(locator);
          const current = JSON.parse(preserved.locator.toString('utf8'));
          preserved.sentinel = path.join(current.home, 'new-lifetime-sentinel');
          await fs.writeFile(preserved.sentinel, 'new lifetime');
          preserved.app = await fs.readdir(c.app);
        }
      }, spawnImpl: engineFixture(c, calls) }), /Installation changed while staging/);
    assert.equal(calls.length, 0);
    for (const stage of stages) await assert.rejects(fs.lstat(stage), { code: 'ENOENT' });
    if (replacement) {
      assert.deepEqual(await fs.readFile(locator), preserved.locator);
      assert.equal(await fs.readFile(preserved.sentinel, 'utf8'), 'new lifetime');
      assert.deepEqual(await fs.readdir(c.app), preserved.app);
    } else {
      await assert.rejects(fs.lstat(locator), { code: 'ENOENT' });
      await assert.rejects(fs.lstat(c.cache), { code: 'ENOENT' });
    }
  });
}

test('a first setup publishes into an installation that another setup made while it staged', async t => {
  const c = await owned(t), calls = [];
  const options = settings(c, { async downloadImpl(spec, archive) { await fs.writeFile(archive, c.value.bytes); }, spawnImpl: engineFixture(c, calls) });
  assert.deepEqual(await main(['setup'], { ...options, async downloadImpl(spec, archive) {
    await main(['setup'], options);
    await fs.writeFile(archive, c.value.bytes);
  } }), { code: 0, signal: null });
  assert.deepEqual(calls.map(call => call.args.at(-1)), ['cache', 'select']);
});
