'use strict';
// U01: after setup, name the stackbite command PATH resolves when it is not this
// package's version. Nothing found on PATH is ever written, replaced or run.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { main } = require('./fixtures').bootstrap;
const { inspectCommandResolution, reportCommandResolution, describeFinding, managedLauncher, pathCommands } = require('../lib/command-resolution');
const { fixture, publishFixture, COMMIT } = require('./fixtures');
const VERSION = require('../../../package.json').version;
const OLD = '0.5.123';

function capture() {
  const lines = [];
  return { stderr: { write(text) { lines.push(text); return true; } }, text: () => lines.join('') };
}
// The engine's --managed-launcher answer, and nothing else, may be started.
function engine(code, calls = []) {
  return (executable, argv, options) => {
    calls.push({ executable, argv, stdio: options.stdio });
    assert.equal(argv[0], '--managed-launcher');
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('exit', code, null));
    return child;
  };
}
const noSpawn = () => assert.fail('nothing on PATH may be started');
const slashes = value => value.split(path.sep).join('/');
function launcherText(platform, home, state) {
  if (platform === 'win32') {
    return '@echo off\r\nrem Stackbite managed launcher\r\nsetlocal\r\nset "STACKBITE_HOME=' + home + '"\r\n'
      + 'set "STACKBITE_STATE_DIR=' + state + '"\r\n"' + home + path.sep + 'stackbite.exe" %*\r\nexit /b %errorlevel%\r\n';
  }
  return '#!/bin/sh\n# Stackbite managed launcher\nif [ -z "$' + '{STACKBITE_STATE_DIR:-}" ]; then\n  STACKBITE_STATE_DIR=\''
    + slashes(state) + '\'\n  export STACKBITE_STATE_DIR\nfi\nexec \'' + slashes(home) + '/stackbite\' "$@"\n';
}
async function image(directory, version, commit, platform) {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'portable.json'), JSON.stringify({ product: 'Stackbite', command: 'stackbite', version, commit }));
  await fs.writeFile(path.join(directory, platform === 'win32' ? 'install.ps1' : 'install.sh'), '# inert installer');
  return directory;
}
// A global npm registration of this version, an installed image of it, and an
// older installation whose launcher directory is first on PATH.
async function layout(t, platform) {
  const area = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-u01-')));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const windows = platform === 'win32';
  const prefix = path.join(area, 'npm'), modules = windows ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
  const packageRoot = path.join(modules, 'stackbite'), entry = path.join(packageRoot, 'packaging/npm/bin/stackbite.js');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  // npm installs a bin entry executable; a POSIX shell (and pathCommands) skips one that is not.
  await fs.writeFile(entry, '// inert npm entry', { mode: 0o755 });
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'stackbite', version: VERSION,
    bin: { stackbite: 'packaging/npm/bin/stackbite.js' } }));
  const npmBin = windows ? prefix : path.join(prefix, 'bin');
  await fs.mkdir(npmBin, { recursive: true });
  // npm's own Windows shim text; elsewhere npm's link to the package entry. A
  // Windows host without the symlink privilege gets a regular stand-in, which
  // is (correctly) not this package's command: linked says which one exists.
  const ownFile = path.join(npmBin, windows ? 'stackbite.cmd' : 'stackbite');
  let linked = !windows;
  if (windows) await fs.writeFile(ownFile, '@ECHO off\r\nnode "%~dp0\\node_modules\\stackbite\\packaging\\npm\\bin\\stackbite.js" %*\r\n');
  else {
    try { await fs.symlink(entry, ownFile, 'file'); }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      linked = false;
      await fs.writeFile(ownFile, '#!/usr/bin/env node\n', { mode: 0o755 });
    }
  }
  const app = path.join(area, 'data', 'app'), state = path.join(area, 'state');
  const current = await image(path.join(app, 'current'), VERSION, COMMIT, platform);
  const previous = await image(path.join(app, 'previous'), OLD, 'b'.repeat(40), platform);
  const oldBin = path.join(area, 'home', '.local', 'bin');
  await fs.mkdir(oldBin, { recursive: true });
  const stale = path.join(oldBin, windows ? 'stackbite.cmd' : 'stackbite');
  const spec = { version: VERSION, commit: COMMIT, platform };
  const options = (first, spawnImpl) => ({ spec, platform, packageRoot, spawnImpl,
    installed: { home: current, executable: path.join(current, 'stackbite') },
    environment: { PATH: [first, npmBin].join(path.delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD' } });
  return { area, prefix, packageRoot, npmBin, ownFile, app, state, current, previous, oldBin, stale, options, windows, linked };
}

for (const platform of ['win32', 'linux', 'darwin']) {
  test(platform + ': an older managed launcher ahead of the npm command is named with its version and exact fix', async t => {
    const c = await layout(t, platform), calls = [];
    const text = launcherText(platform, c.previous, c.state);
    await fs.writeFile(c.stale, text, { mode: 0o755 });
    assert.deepEqual(managedLauncher(text, c.windows), { home: c.windows ? c.previous : slashes(c.previous),
      image: c.windows ? c.previous + path.sep + 'stackbite.exe' : slashes(c.previous) + '/stackbite' });
    const out = capture();
    const finding = await reportCommandResolution({ ...c.options(c.oldBin, engine(0, calls)), stderr: out.stderr });
    assert.deepEqual(finding.winner, { file: c.stale, directory: c.oldBin, kind: 'launcher', version: OLD, managed: true });
    assert.deepEqual(finding.own, { directory: c.npmBin, file: c.ownFile });
    const installer = path.join(c.current, c.windows ? 'install.ps1' : 'install.sh');
    assert.deepEqual(finding.fix, { kind: 'update-launcher', command: c.windows
      ? 'powershell -NoProfile -ExecutionPolicy Bypass -File "' + installer + '"' : "sh '" + installer + "'" });
    // Ownership came from the verified image's engine, asked about exactly that file.
    assert.deepEqual(calls, [{ executable: path.join(c.current, 'stackbite' + (c.windows ? '.exe' : '')),
      argv: ['--managed-launcher', c.stale], stdio: 'ignore' }]);
    const report = out.text();
    assert.ok(report.startsWith('Stackbite: warning: the "stackbite" command in your shell does not run this npm package (' + VERSION + ').\n'));
    for (const expected of ['PATH picks: ' + c.stale, 'StackBite-managed launcher (ownership verified) and runs version ' + OLD,
      'This package: ' + c.ownFile + ' (later on PATH', 'To make that launcher run ' + VERSION + ': ' + finding.fix.command]) {
      assert.ok(report.includes(expected), expected);
    }
    // Nothing was reconciled by JavaScript: the launcher bytes are untouched.
    assert.equal(await fs.readFile(c.stale, 'utf8'), text);
  });

  test(platform + ': a launcher the engine does not vouch for is reported and left unchanged', async t => {
    const c = await layout(t, platform), text = launcherText(platform, c.previous, c.state);
    await fs.writeFile(c.stale, text, { mode: 0o755 });
    for (const spawnImpl of [engine(1), () => { throw new Error('engine cannot start'); }]) {
      const finding = await inspectCommandResolution(c.options(c.oldBin, spawnImpl));
      assert.equal(finding.winner.managed, false);
      assert.equal(finding.winner.version, OLD);
      assert.equal(finding.fix.kind, 'run-package');
      const report = describeFinding(finding);
      assert.match(report, /ownership could not be verified/);
      assert.ok(report.includes('StackBite left ' + c.stale + ' unchanged.'));
      assert.ok(report.includes('put ' + c.npmBin + ' before ' + c.oldBin + ' on PATH'));
      assert.doesNotMatch(report, /install\.(ps1|sh)/);
    }
    assert.equal(await fs.readFile(c.stale, 'utf8'), text);
  });

  test(platform + ': an unknown file ahead on PATH is never started, proven or modified', async t => {
    const c = await layout(t, platform);
    const texts = ['#!/bin/sh\nexec /opt/other/stackbite "$@"\n',
      launcherText(platform, c.previous, c.state).replace('managed launcher', 'managed launcher '),
      launcherText(platform, c.previous, c.state) + (c.windows ? 'rem extra\r\n' : '# extra\n')];
    for (const text of texts) {
      await fs.writeFile(c.stale, text, { mode: 0o755 });
      assert.equal(managedLauncher(text, c.windows), null);
      const finding = await inspectCommandResolution(c.options(c.oldBin, noSpawn));
      assert.deepEqual(finding.winner, { file: c.stale, directory: c.oldBin, kind: 'unknown', version: null, managed: false });
      const report = describeFinding(finding);
      assert.match(report, /a file StackBite did not create or cannot identify and runs an unknown version/);
      assert.match(report, /or remove that file yourself if it is stale/);
      assert.equal(await fs.readFile(c.stale, 'utf8'), text);
    }
  });

  test(platform + ': nothing is reported when the shell already runs this version', async t => {
    const c = await layout(t, platform), out = capture();
    // This package's command is first.
    if (c.windows || c.linked) assert.equal(await reportCommandResolution({ ...c.options(c.npmBin, noSpawn), stderr: out.stderr }), null);
    else t.diagnostic('own POSIX npm link not checked: this Windows host does not permit file symlinks');
    // A managed launcher of this same release is first (the reconciled state).
    await fs.writeFile(c.stale, launcherText(platform, c.current, c.state), { mode: 0o755 });
    assert.equal(await reportCommandResolution({ ...c.options(c.oldBin, noSpawn), stderr: out.stderr }), null);
    // No PATH, an empty directory first, and a package that is not a global registration.
    await fs.unlink(c.stale);
    if (c.windows || c.linked) assert.equal(await reportCommandResolution({ ...c.options(c.oldBin, noSpawn), stderr: out.stderr }), null);
    assert.equal(await reportCommandResolution({ ...c.options(c.oldBin, noSpawn), environment: {}, stderr: out.stderr }), null);
    await fs.writeFile(c.stale, launcherText(platform, c.previous, c.state), { mode: 0o755 });
    const source = path.join(c.area, 'checkout', 'stackbite');
    await fs.mkdir(source, { recursive: true });
    assert.equal(await reportCommandResolution({ ...c.options(c.oldBin, noSpawn), packageRoot: source, stderr: out.stderr }), null);
    assert.equal(out.text(), '');
  });

  test(platform + ': a newer launcher ahead on PATH asks for an npm update, not a downgrade', async t => {
    const c = await layout(t, platform);
    const next = VERSION.replace(/\d+$/, patch => String(Number(patch) + 1));
    const newer = await image(path.join(c.app, 'newer'), next, 'c'.repeat(40), platform);
    await fs.writeFile(c.stale, launcherText(platform, newer, c.state), { mode: 0o755 });
    const finding = await inspectCommandResolution(c.options(c.oldBin, engine(0)));
    assert.deepEqual(finding.fix, { kind: 'update-package', command: 'npm install --global stackbite@' + next });
    assert.match(describeFinding(finding), /This npm package is older\. To update it: npm install --global stackbite@/);
  });
}

test('another npm installation ahead on PATH is identified by its package version', async t => {
  const c = await layout(t, 'win32');
  const other = path.join(c.area, 'other-npm'), root = path.join(other, 'node_modules', 'stackbite');
  await fs.mkdir(path.join(root, 'packaging/npm/bin'), { recursive: true });
  await fs.writeFile(path.join(root, 'packaging/npm/bin/stackbite.js'), '// other');
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'stackbite', version: OLD }));
  await fs.writeFile(path.join(other, 'stackbite.cmd'), '@ECHO off\r\nnode "%~dp0\\node_modules\\stackbite\\packaging\\npm\\bin\\stackbite.js" %*\r\n');
  const finding = await inspectCommandResolution(c.options(other, noSpawn));
  assert.deepEqual([finding.winner.kind, finding.winner.version, finding.winner.managed], ['npm', OLD, false]);
  assert.match(describeFinding(finding), /another npm installation of stackbite and runs version 0\.5\.123/);
});

test('PATH order, PATHEXT order and unusable entries follow the shell', async t => {
  const c = await layout(t, 'win32');
  await fs.writeFile(path.join(c.oldBin, 'stackbite.cmd'), 'cmd');
  await fs.writeFile(path.join(c.oldBin, 'stackbite.exe'), 'exe');
  await fs.mkdir(path.join(c.area, 'directory-named', 'stackbite.exe'), { recursive: true });
  const environment = { Path: ['relative', '', '"' + path.join(c.area, 'directory-named') + '"', path.join(c.area, 'missing'),
    c.oldBin, c.oldBin, c.npmBin].join(path.delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.deepEqual(await pathCommands(environment, 'win32'), [
    { directory: c.oldBin, file: path.join(c.oldBin, 'stackbite.exe') }, { directory: c.npmBin, file: c.ownFile }]);
});

test('setup asks the engine to repair a shadow and reports the remaining command', async t => {
  const area = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-u01-main-')));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const platform = 'linux', home = path.join(area, 'home'), prefix = path.join(area, 'npm');
  const packageRoot = path.join(prefix, 'lib/node_modules/stackbite'), entry = path.join(packageRoot, 'packaging/npm/bin/stackbite.js');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, '// inert npm entry');
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'stackbite', version: VERSION,
    bin: { stackbite: 'packaging/npm/bin/stackbite.js' } }));
  const npmCli = path.join(area, 'npm-cli.js'); await fs.writeFile(npmCli, '// inert tool');
  await fs.mkdir(path.join(prefix, 'bin'));
  const previous = await image(path.join(area, 'old', 'app', 'previous'), OLD, 'b'.repeat(40), platform);
  const oldBin = path.join(area, 'old', 'bin'), stale = path.join(oldBin, 'stackbite');
  await fs.mkdir(oldBin, { recursive: true }); await fs.mkdir(home);
  const text = launcherText(platform, previous, path.join(area, 'state'));
  await fs.writeFile(stale, text, { mode: 0o755 });
  const value = fixture(platform), out = capture(), calls = [];
  const options = { packageRoot, npmCli, platform, arch: 'x64', glibcVersionRuntime: '2.28', manifest: value.manifest,
    cache: path.join(area, 'cache'), stderr: out.stderr, progress() {}, publishImpl: publishFixture,
    environment: { HOME: home, USERPROFILE: home, PATH: [oldBin, path.join(prefix, 'bin')].join(path.delimiter) },
    async downloadImpl(spec, archive) { await fs.writeFile(archive, value.bytes); }, spawnImpl: engine(0, calls) };
  // First publication, then an already installed setup: both name the PATH command.
  for (const round of [1, 2]) {
    assert.deepEqual(await main(['setup'], options), { code: 0, signal: null }, 'round ' + round);
  }
  assert.deepEqual(calls.map(({ argv }) => argv[0] === '--record-install' ? [argv[0], ...argv.slice(2)] : argv), [
    ['--managed-launcher', stale],
    ['--managed-launcher', stale],
    ['--record-install', '-', 'reconcile'],
  ]);
  const report = out.text();
  assert.equal(report.split('does not run this npm package (' + VERSION + ')').length - 1, 2);
  assert.ok(report.includes('PATH picks: ' + stale));
  assert.ok(report.includes('runs version ' + OLD));
  assert.ok(report.includes('(no stackbite command from it is on PATH)'));
  assert.equal(await fs.readFile(stale, 'utf8'), text);
  // A failing inspection never fails setup.
  assert.deepEqual(await main(['setup'], { ...options, commandCheck: reportCommandResolution,
    spawnImpl() { throw new Error('unexpected'); } }), { code: 0, signal: null });
});

test('a repaired PATH command is rechecked before a warning can be printed', async t => {
  const c = await layout(t, 'linux');
  await fs.writeFile(c.stale, launcherText('linux', c.previous, c.state), { mode: 0o755 });
  const out = capture();
  let attempts = 0;
  const finding = await reportCommandResolution({
    ...c.options(c.oldBin, engine(0)), stderr: out.stderr,
    async repair() {
      attempts++;
      await fs.writeFile(c.stale, launcherText('linux', c.current, c.state));
      return true;
    },
  });
  assert.equal(attempts, 1);
  assert.equal(finding, null);
  assert.equal(out.text(), '');
});
