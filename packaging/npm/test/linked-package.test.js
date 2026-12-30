'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { main } = require('./fixtures').bootstrap;
const { registration } = require('../lib/uninstall-registration');
const { fixture, publishFixture, area } = require('./fixtures');

const platform = process.platform, SOURCE = path.resolve(__dirname, '../../..');
const directoryLink = (target, link) => fs.symlink(target, link, platform === 'win32' ? 'junction' : 'dir');

for (const kind of ['directory link', 'hard-linked package.json']) test(`a package behind a ${kind} answers, installs and launches; only its removal is refused`, async t => {
  const c = await area(t, 'stackbite-linked-'), root = await fs.realpath(c.directory);
  const store = path.join(root, 'store'), modules = path.join(root, 'prefix', platform === 'win32' ? '' : 'lib', 'node_modules');
  const packageRoot = path.join(modules, 'stackbite');
  await fs.mkdir(store); await fs.mkdir(modules, { recursive: true });
  await fs.writeFile(path.join(store, 'package.json'), '{"name":"stackbite"}');
  if (kind === 'directory link') await directoryLink(store, packageRoot);
  else { await fs.mkdir(packageRoot); await fs.link(path.join(store, 'package.json'), path.join(packageRoot, 'package.json')); }
  assert.equal(await registration(packageRoot), null);

  const value = fixture(platform), launches = [], output = [];
  let downloads = 0;
  const options = { manifest: value.manifest, platform, arch: platform === 'darwin' ? 'arm64' : 'x64', environment: c.environment, packageRoot,
    publishImpl: publishFixture, progress: () => {}, stdout: { write: text => output.push(text) }, stderr: { write: () => {} },
    downloadImpl: async (_, archive) => { downloads++; await fs.writeFile(archive, value.bytes, { flag: 'wx' }); },
    spawnImpl(executable, argv, { env }) {
      launches.push({ argv, registered: Object.hasOwn(env, 'STACKBITE_NPM_REGISTRATION') });
      const child = new EventEmitter();
      process.nextTick(() => child.emit('exit', 0, null));
      return child;
    } };
  for (const argv of [['--help'], ['--version']]) assert.deepEqual(await main(argv, options), { code: 0, signal: null });
  assert.match(output.join(''), /^usage: stackbite [^]*\nStackbite \d/);
  assert.equal(downloads + launches.length, 0);
  const commands = [['room', 'list'], ['room', 'list'], ['--help'], ['--version']];
  for (const argv of commands) assert.deepEqual(await main(argv, options), { code: 0, signal: null });
  assert.equal(downloads, 1);
  assert.deepEqual(launches, commands.map(argv => ({ argv, registered: false })));
  await assert.rejects(main(['uninstall'], options), /Linked npm registration preserved; remove it through its original package manager/);
  await fs.rm(c.app, { recursive: true });
  await assert.rejects(main(['uninstall'], options), /Linked npm registration preserved/);
  assert.equal(launches.length, commands.length);
  assert.equal(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'), '{"name":"stackbite"}');
});

test('the shipped entry runs from a pnpm layout', async t => {
  const c = await area(t, 'stackbite-pnpm-'), root = await fs.realpath(c.directory);
  const store = path.join(root, 'store'), modules = path.join(root, 'global', '5', 'node_modules');
  const virtual = path.join(modules, '.pnpm', 'stackbite@0.0.0', 'node_modules', 'stackbite');
  await fs.mkdir(store); await fs.mkdir(path.join(virtual, 'packaging'), { recursive: true });
  await fs.cp(path.join(SOURCE, 'package.json'), path.join(store, 'package.json'));
  await fs.link(path.join(store, 'package.json'), path.join(virtual, 'package.json'));
  await fs.cp(path.join(SOURCE, 'packaging', 'npm'), path.join(virtual, 'packaging', 'npm'), { recursive: true });
  await directoryLink(virtual, path.join(modules, 'stackbite'));
  const env = { ...process.env, ...c.environment, STACKBITE_STATE_DIR: path.join(root, 'state') };
  const run = (...argv) => spawnSync(process.execPath, [path.join(modules, 'stackbite', 'packaging', 'npm', 'bin', 'stackbite.js'), ...argv],
    { env, encoding: 'utf8', timeout: 20000 });
  const { version } = require('../../../package.json');
  const answered = run('--version'), help = run('--help'), check = run('setup', '--check');
  assert.equal(answered.status, 0, answered.stderr); assert.ok(answered.stdout.startsWith(`Stackbite ${version} (`));
  assert.equal(help.status, 0, help.stderr); assert.match(help.stdout, /^usage: stackbite /);
  assert.equal(check.status, 1); assert.match(check.stderr, /not cached; run stackbite setup/);
});

test('a pnpm virtual-store copy (nlink === 1) is never treated as an npm global prefix', async t => {
  const c = await area(t, 'stackbite-pnpm-copy-'), root = await fs.realpath(c.directory);
  const virtual = path.join(root, 'global', '5', 'node_modules', '.pnpm', 'stackbite@0.13.8', 'node_modules', 'stackbite');
  await fs.mkdir(virtual, { recursive: true });
  await fs.writeFile(path.join(virtual, 'package.json'), '{"name":"stackbite"}');
  for (const removing of [false, true]) {
    assert.equal(await registration(virtual, 'win32', removing), null);
    assert.equal(await registration(virtual, 'linux', removing), null);
    assert.equal(await registration(virtual, 'darwin', removing), null);
  }
  const value = fixture(platform), launches = [];
  const options = {
    manifest: value.manifest, platform, arch: platform === 'darwin' ? 'arm64' : 'x64',
    environment: c.environment, packageRoot: virtual, publishImpl: publishFixture,
    progress: () => {}, stdout: { write: () => {} }, stderr: { write: () => {} },
    downloadImpl: async (_, archive) => { await fs.writeFile(archive, value.bytes, { flag: 'wx' }); },
    spawnImpl(_executable, argv, { env }) {
      launches.push({ argv, registered: Object.hasOwn(env, 'STACKBITE_NPM_REGISTRATION') });
      const child = new EventEmitter(); process.nextTick(() => child.emit('exit', 0, null)); return child;
    },
  };
  // With cached runtime: uninstall passes no npm registration pointing at .pnpm.
  assert.deepEqual(await main(['room', 'list'], options), { code: 0, signal: null });
  assert.deepEqual(await main(['uninstall'], options), { code: 0, signal: null });
  assert.deepEqual(launches, [
    { argv: ['room', 'list'], registered: false },
    { argv: ['uninstall'], registered: false },
  ]);
  // Without cached runtime: uninstall never runs npm uninstall against .pnpm.
  await fs.rm(c.app, { recursive: true });
  await assert.rejects(main(['uninstall'], options), { code: 'STACKBITE_NOT_CACHED' });
  assert.equal(launches.length, 2);
});
