'use strict';
// C05 N01-N10: the npm CLI that removes this package's global registration is
// found when Node (A), the global prefix (B) and npm (C) live in separate roots,
// and only a verified npm package CLI is ever launched. Every fixture is a
// disposable tree; the real global npm is never run.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { npmProgram, descriptor, removeRegistration, registration, optionalDescriptor, settleWithoutNpm } = require('../lib/uninstall-registration');

const ACCEPTED = { code: 0, signal: null };
const APPLY = ['uninstall', '--all', '--apply'];
const noResolve = () => { const error = new Error('fixture: no module resolution'); error.code = 'MODULE_NOT_FOUND'; throw error; };

async function area(t, name = 'stackbite-npm-cli-') {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), name)));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

// An npm package fixture whose CLI records its argv and removes only the exact
// `--prefix` registration it is asked to uninstall.
const recordingCli = `'use strict';
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), prefix = args[args.indexOf('--prefix') + 1];
fs.writeFileSync(path.join(__dirname, '..', 'argv.json'), JSON.stringify(args));
const modules = process.platform === 'win32' ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
fs.rmSync(path.join(modules, args[args.indexOf('--prefix') + 2]), { recursive: true });
`;

async function npmPackage(directory, metadata = {}) {
  await fs.mkdir(path.join(directory, 'bin'), { recursive: true });
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: 'npm', version: '11.0.0-fixture',
    bin: { npm: 'bin/npm-cli.js', npx: 'bin/npx-cli.js' }, ...metadata }));
  await fs.writeFile(path.join(directory, 'bin', 'npm-cli.js'), recordingCli);
  await fs.writeFile(path.join(directory, 'bin', 'npx-cli.js'), '// inert npx');
  return path.join(directory, 'bin', 'npm-cli.js');
}

// Node root A, global prefix B with this registration, npm root C.
async function separated(t, platform, prefixName = 'prefix B') {
  const root = await area(t);
  const windows = platform === 'win32';
  const nodeRoot = path.join(root, 'node A'), prefix = path.join(root, prefixName), npmHome = path.join(root, 'npm C');
  const node = windows ? path.join(nodeRoot, 'node.exe') : path.join(nodeRoot, 'bin', 'node');
  await fs.mkdir(path.dirname(node), { recursive: true });
  await fs.writeFile(node, 'inert node');
  const modules = windows ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
  const packageRoot = path.join(modules, 'stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
  await fs.mkdir(path.join(modules, 'neighbour'));
  await fs.writeFile(path.join(modules, 'neighbour', 'package.json'), '{"name":"neighbour"}');
  const npmShims = windows ? npmHome : path.join(npmHome, 'bin');
  const npmRoot = windows ? path.join(npmHome, 'node_modules', 'npm') : path.join(npmHome, 'lib', 'node_modules', 'npm');
  const cli = await npmPackage(npmRoot);
  await fs.mkdir(npmShims, { recursive: true });
  return { root, node, nodeRoot, prefix, packageRoot, modules, npmHome, npmShims, npmRoot, cli };
}

const windowsCmdShim = `:: Created by npm, please don't edit manually.\r\n@ECHO OFF\r\nSETLOCAL\r\nSET "NODE_EXE=%~dp0\\node.exe"\r\n`
  + `SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n`;
const windowsPs1Shim = '#!/usr/bin/env pwsh\n$NPM_CLI_JS="$PSScriptRoot/node_modules/npm/bin/npm-cli.js"\n& node $NPM_CLI_JS $args\n';

// Real symbolic links where the host allows them; otherwise the same links
// presented through the injected fs, so the POSIX layout runs on every host.
async function linker(t) {
  const links = new Map();
  let emulated = false;
  const io = {
    async realpath(file) {
      for (const [link, target] of links) {
        if (file === link || file.startsWith(link + path.sep)) return fs.realpath(target + file.slice(link.length));
      }
      return fs.realpath(file);
    },
    async lstat(file) {
      if (links.has(file)) { const info = await fs.lstat(links.get(file)); return Object.assign(Object.create(info), { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false }); }
      return fs.lstat(file);
    },
    readFile: (...args) => fs.readFile(...args),
  };
  return {
    io,
    async link(target, at) {
      await fs.mkdir(path.dirname(at), { recursive: true });
      if (!emulated) {
        try { await fs.symlink(path.relative(path.dirname(at), target), at); return; }
        catch (error) { if (error.code !== 'EPERM') throw error; emulated = true; t.diagnostic('host refuses symlinks: links are emulated through the injected fs'); }
      }
      links.set(at, target);
    },
  };
}

function spy(t, layout) {
  const calls = [];
  const launch = async (node, args, environment) => {
    calls.push({ node, args, environment });
    // The launched CLI is the fixture's verified npm, never the host's npm.
    assert.ok(args[0].startsWith(layout.root + path.sep), `launched CLI ${args[0]} is outside the fixture`);
    await fs.rm(layout.packageRoot, { recursive: true });
    return ACCEPTED;
  };
  return { calls, launch };
}

async function sharedRootsRemain(layout) {
  assert.equal((await fs.stat(layout.node)).isFile(), true);
  assert.equal((await fs.stat(layout.cli)).isFile(), true);
  assert.equal((await fs.stat(path.join(layout.npmRoot, 'package.json'))).isFile(), true);
  assert.equal((await fs.stat(layout.prefix)).isDirectory(), true);
  assert.equal(await fs.readFile(path.join(layout.modules, 'neighbour', 'package.json'), 'utf8'), '{"name":"neighbour"}');
}

test('N01 Unix prefix symlinks: a Homebrew/nvm style linked node and npm reach the real npm CLI', async t => {
  const root = await area(t);
  const { io, link } = await linker(t);
  const cellar = path.join(root, 'Cellar', 'node', '24.0.0');
  const realNode = path.join(cellar, 'bin', 'node');
  await fs.mkdir(path.dirname(realNode), { recursive: true });
  await fs.writeFile(realNode, 'inert node');
  const cli = await npmPackage(path.join(cellar, 'lib', 'node_modules', 'npm'));
  const prefix = path.join(root, 'usr local');
  const packageRoot = path.join(prefix, 'lib', 'node_modules', 'stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
  const bin = path.join(prefix, 'bin');
  await link(realNode, path.join(bin, 'node'));
  await link(cli, path.join(bin, 'npm'));
  assert.equal(await registration(packageRoot, 'linux'), prefix);
  const base = { platform: 'linux', resolve: noResolve, io, environment: {} };
  // The linked node's real distribution holds npm.
  assert.equal(await npmProgram(packageRoot, path.join(bin, 'node'), base), cli);
  // A node without npm beside it still reaches npm through the linked PATH shim.
  const bare = path.join(root, 'bare', 'bin', 'node');
  await fs.mkdir(path.dirname(bare), { recursive: true });
  await fs.writeFile(bare, 'inert node');
  assert.equal(await npmProgram(packageRoot, bare, { ...base, environment: { PATH: bin } }), cli);
  // A link that resolves outside an npm package is refused.
  await link(path.join(root, 'bare', 'bin', 'node'), path.join(root, 'evil', 'bin', 'npm'));
  await assert.rejects(npmProgram(packageRoot, bare, { ...base, environment: { PATH: path.join(root, 'evil', 'bin') } }),
    { code: 'STACKBITE_NPM_CLI_UNAVAILABLE', message: /PATH: npm CLI target mismatch/ });
});

for (const platform of ['win32', 'linux']) {
  test(`N02 ${platform} Node, prefix and npm in three separate roots remove only this registration`, async t => {
    const layout = await separated(t, platform);
    const base = { packageRoot: layout.packageRoot, platform, nodeExecutable: layout.node, resolve: noResolve };
    // Nothing next to Node and no npm in the prefix: npm's own context or PATH qualifies C.
    await assert.rejects(descriptor({ ...base, environment: {} }), { code: 'STACKBITE_NPM_CLI_UNAVAILABLE' });
    for (const environment of [{ npm_execpath: layout.cli }, { PATH: [path.join(layout.root, 'empty'), layout.npmShims].join(path.delimiter) }]) {
      if (environment.PATH) {
        await fs.mkdir(path.join(layout.root, 'empty'), { recursive: true });
        await fs.writeFile(path.join(layout.npmShims, platform === 'win32' ? 'npm.cmd' : 'npm'),
          platform === 'win32' ? windowsCmdShim : '#!/bin/sh\nexec node "$basedir/../lib/node_modules/npm/bin/npm-cli.js" "$@"\n');
      }
      assert.deepEqual(await descriptor({ ...base, environment }),
        { root: layout.packageRoot, prefix: layout.prefix, node: layout.node, cli: layout.cli });
    }
    const { calls, launch } = spy(t, layout);
    assert.deepEqual(await removeRegistration(APPLY, ACCEPTED, { npm_execpath: layout.cli }, launch, base), ACCEPTED);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].node, layout.node);
    assert.deepEqual(calls[0].args, [layout.cli, 'uninstall', '--global', '--prefix', layout.prefix,
      'stackbite', '--ignore-scripts', '--offline', '--no-audit', '--no-fund']);
    await assert.rejects(fs.stat(layout.packageRoot), { code: 'ENOENT' });
    await sharedRootsRemain(layout);
  });
}

test('N02 the same root for Node, prefix and npm and an npm upgraded into the prefix both qualify', async t => {
  const root = await area(t);
  const prefix = path.join(root, 'nodejs');
  const node = path.join(prefix, 'node.exe');
  const packageRoot = path.join(prefix, 'node_modules', 'stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(node, 'inert node');
  await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
  const cli = await npmPackage(path.join(prefix, 'node_modules', 'npm'));
  assert.equal(await npmProgram(packageRoot, node, { platform: 'win32', resolve: noResolve, environment: {}, prefix }), cli);
  assert.deepEqual(await descriptor({ packageRoot, platform: 'win32', nodeExecutable: node, resolve: noResolve, environment: {} }),
    { root: packageRoot, prefix, node, cli });
  // Module resolution keeps its first place only for this registration's own npm
  // or the Node distribution's npm. Any other hit is rejected and the search continues.
  const resolveTo = target => (request, { paths }) => {
    assert.equal(request, 'npm/package.json'); assert.deepEqual(paths, [packageRoot, prefix]); return path.join(target, 'package.json');
  };
  assert.equal(await npmProgram(packageRoot, node, { platform: 'win32', resolve: resolveTo(path.join(prefix, 'node_modules', 'npm')), environment: {}, prefix }), cli);
  const elsewhere = await npmPackage(path.join(root, 'resolved', 'npm'));
  const resolve = resolveTo(path.dirname(path.dirname(elsewhere)));
  assert.equal(await npmProgram(packageRoot, node, { platform: 'win32', resolve, environment: {}, prefix }), cli);
  await fs.rm(path.join(prefix, 'node_modules', 'npm'), { recursive: true });
  await assert.rejects(npmProgram(packageRoot, node, { platform: 'win32', resolve, environment: {}, prefix }),
    { code: 'STACKBITE_NPM_CLI_UNAVAILABLE', message: /resolve: resolved npm is outside the prefix and Node distribution/ });
});

test('N03 Windows npm.cmd and npm.ps1 shims qualify by their package link, never by running them', async t => {
  const layout = await separated(t, 'win32');
  const base = { platform: 'win32', resolve: noResolve };
  for (const [name, body] of [['npm.cmd', windowsCmdShim], ['npm.ps1', windowsPs1Shim]]) {
    for (const stale of ['npm.cmd', 'npm.ps1']) await fs.rm(path.join(layout.npmShims, stale), { force: true });
    // A shim that would run anything if executed: it is only read.
    await fs.writeFile(path.join(layout.npmShims, name), body + 'exit 99\r\n');
    for (const key of ['PATH', 'Path']) {
      assert.equal(await npmProgram(layout.packageRoot, layout.node, { ...base, environment: { [key]: layout.npmShims } }), layout.cli);
    }
  }
  await fs.rm(layout.npmRoot, { recursive: true });
  await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...base, environment: { Path: layout.npmShims } }),
    { code: 'STACKBITE_NPM_CLI_UNAVAILABLE', message: /PATH: absent/ });
});

test('N04 a custom prefix with spaces and Unicode reaches npm as one argv element through a real spawn', async t => {
  const layout = await separated(t, process.platform, 'npm 전역 prefix & (x86) ü');
  const options = { packageRoot: layout.packageRoot, platform: process.platform, nodeExecutable: process.execPath, resolve: noResolve };
  const spawned = [];
  const launch = async (node, args, environment) => {
    spawned.push([node, ...args]);
    assert.equal(node, process.execPath);
    assert.equal(args[0], layout.cli);
    const result = spawnSync(node, args, { env: environment, shell: false, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return { code: result.status, signal: result.signal };
  };
  assert.deepEqual(await removeRegistration(APPLY, ACCEPTED, { npm_execpath: layout.cli }, launch, options), ACCEPTED);
  assert.equal(spawned.length, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(layout.npmRoot, 'argv.json'), 'utf8')),
    ['uninstall', '--global', '--prefix', layout.prefix, 'stackbite', '--ignore-scripts', '--offline', '--no-audit', '--no-fund']);
  await assert.rejects(fs.stat(layout.packageRoot), { code: 'ENOENT' });
  await sharedRootsRemain(layout);
});

test('N05 an npx cache copy is no global registration and never looks for or runs npm', async t => {
  const root = await area(t);
  const packageRoot = path.join(root, 'npm-cache', '_npx', '0123abcd', 'node_modules', 'stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
  const resolve = () => assert.fail('npx copies never resolve npm');
  const launch = async () => assert.fail('npx copies never run npm');
  for (const platform of ['win32', 'linux']) {
    const options = { packageRoot, platform, nodeExecutable: process.execPath, resolve };
    assert.equal(await descriptor(options), null);
    assert.deepEqual(await removeRegistration(APPLY, ACCEPTED, {}, launch, options), ACCEPTED);
  }
  assert.equal((await fs.stat(packageRoot)).isDirectory(), true);
});

test('N06 a project-local install is source and never looks for or runs npm', async t => {
  const root = await area(t);
  const project = path.join(root, 'project');
  const resolve = () => assert.fail('project-local copies never resolve npm');
  const launch = async () => assert.fail('project-local copies never run npm');
  for (const [platform, modules] of [['win32', path.join(project, 'node_modules')], ['linux', path.join(project, 'lib', 'node_modules')]]) {
    const packageRoot = path.join(modules, 'stackbite');
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
    // Both npm layouts place this copy's prefix at the project, which has its own package.json.
    await fs.writeFile(path.join(project, 'package.json'), '{"name":"user-project"}');
    const options = { packageRoot, platform, nodeExecutable: process.execPath, resolve };
    assert.equal(await descriptor(options), null);
    assert.deepEqual(await removeRegistration(APPLY, ACCEPTED, {}, launch, options), ACCEPTED);
    assert.equal((await fs.stat(packageRoot)).isDirectory(), true);
  }
});

test('N07 a forged npm_execpath or PATH candidate never gains launch authority', async t => {
  const layout = await separated(t, 'win32');
  const evil = path.join(layout.root, 'evil');
  await fs.mkdir(path.join(evil, 'bin'), { recursive: true });
  await fs.writeFile(path.join(evil, 'evil.js'), 'process.exit(0)');
  await fs.writeFile(path.join(evil, 'bin', 'npm-cli.js'), 'process.exit(0)');
  await fs.writeFile(path.join(evil, 'package.json'), '{"name":"not-npm","version":"1.0.0","bin":{"npm":"bin/npm-cli.js"}}');
  const shims = path.join(layout.root, 'forged shims');
  await fs.mkdir(shims);
  const base = { platform: 'win32', resolve: noResolve };
  const forged = [
    [{ npm_execpath: path.join(evil, 'evil.js') }, /npm_execpath: npm CLI target mismatch/],
    [{ npm_execpath: 'node_modules/npm/bin/npm-cli.js' }, /npm_execpath: npm CLI path is not absolute/],
    [{ npm_execpath: path.join(evil, 'bin', 'npm-cli.js') }, /npm_execpath: npm metadata mismatch/],
  ];
  for (const [environment, reason] of forged) {
    await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...base, environment }), { code: 'STACKBITE_NPM_CLI_UNAVAILABLE', message: reason });
  }
  // The first npm on PATH is forged: later PATH entries are not searched.
  await fs.writeFile(path.join(shims, 'npm.cmd'), '@ECHO OFF\r\n"%~dp0\\evil.exe" %*\r\n');
  await fs.writeFile(path.join(layout.npmShims, 'npm.cmd'), windowsCmdShim);
  const path2 = [shims, layout.npmShims].join(path.delimiter);
  await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...base, environment: { PATH: path2 } }), { message: /PATH: npm shim names no npm CLI/ });
  await fs.writeFile(path.join(shims, 'npm.cmd'), windowsCmdShim);
  await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...base, environment: { PATH: path2 } }), { message: /PATH: absent/ });
  const launch = async () => assert.fail('a forged candidate must not run');
  await assert.rejects(removeRegistration(APPLY, ACCEPTED, { PATH: path2, npm_execpath: path.join(evil, 'evil.js') }, launch,
    { packageRoot: layout.packageRoot, platform: 'win32', nodeExecutable: layout.node, resolve: noResolve }), { code: 'STACKBITE_NPM_REGISTRATION_REMAINS' });
  // A verified later source wins over a rejected earlier one, and only it runs.
  await fs.mkdir(path.join(layout.nodeRoot, 'node_modules'));
  await fs.rename(layout.npmRoot, path.join(layout.nodeRoot, 'node_modules', 'npm'));
  layout.npmRoot = path.join(layout.nodeRoot, 'node_modules', 'npm');
  layout.cli = path.join(layout.npmRoot, 'bin', 'npm-cli.js');
  const { calls, launch: verified } = spy(t, layout);
  await removeRegistration(APPLY, ACCEPTED, { PATH: path2, npm_execpath: path.join(evil, 'evil.js') }, verified,
    { packageRoot: layout.packageRoot, platform: 'win32', nodeExecutable: layout.node, resolve: noResolve });
  assert.deepEqual(calls.map(call => [call.node, call.args[0]]), [[layout.node, layout.cli]]);
  await sharedRootsRemain(layout);
});

test('N08 npm metadata or CLI target mismatch is refused', async t => {
  const layout = await separated(t, 'win32');
  const options = { platform: 'win32', resolve: noResolve, environment: { npm_execpath: layout.cli } };
  const metadata = path.join(layout.npmRoot, 'package.json');
  const original = await fs.readFile(metadata);
  const cases = [
    [{ name: 'npm', version: '11.0.0', bin: { npm: 'bin/other-cli.js' } }, /npm metadata mismatch/],
    [{ name: 'npm', bin: { npm: 'bin/npm-cli.js' } }, /npm metadata mismatch/],
    [{ name: 'yarn', version: '1.0.0', bin: { npm: 'bin/npm-cli.js' } }, /npm metadata mismatch/],
    [{ name: 'npm', version: '11.0.0', bin: 'bin/npm-cli.js' }, /npm metadata mismatch/],
    ['{not json', /npm metadata is not JSON/],
  ];
  for (const [value, reason] of cases) {
    await fs.writeFile(metadata, typeof value === 'string' ? value : JSON.stringify(value));
    await assert.rejects(npmProgram(layout.packageRoot, layout.node, options), { code: 'STACKBITE_NPM_CLI_UNAVAILABLE', message: reason });
  }
  await fs.writeFile(metadata, original);
  assert.equal(await npmProgram(layout.packageRoot, layout.node, options), layout.cli);
  // npx's CLI of a genuine npm package is not npm's CLI.
  await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...options, environment: { npm_execpath: path.join(layout.npmRoot, 'bin', 'npx-cli.js') } }),
    { message: /npm_execpath: npm CLI target mismatch/ });
  // The named CLI is not a file.
  await fs.rm(layout.cli);
  await fs.mkdir(layout.cli);
  await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...options, environment: { PATH: layout.npmShims } }), { code: 'STACKBITE_NPM_CLI_UNAVAILABLE' });
  await fs.writeFile(path.join(layout.npmShims, 'npm.cmd'), windowsCmdShim);
  await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...options, environment: { PATH: layout.npmShims } }),
    { message: /PATH: npm CLI target mismatch/ });
});

test('N09 failed npm removal through a separated npm restores the ordinary command', async t => {
  const platform = process.platform;
  const layout = await separated(t, platform, 'prefix B with space');
  const relative = 'packaging/npm/bin/stackbite.js';
  const entry = path.join(layout.packageRoot, relative);
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.copyFile(path.join(__dirname, '../bin/stackbite.js'), entry);
  await fs.writeFile(path.join(layout.packageRoot, 'package.json'), JSON.stringify({ name: 'stackbite', bin: { stackbite: relative } }));
  const shim = platform === 'win32' ? path.join(layout.prefix, 'stackbite.cmd') : path.join(layout.prefix, 'bin', 'stackbite');
  await fs.mkdir(path.dirname(shim), { recursive: true });
  if (platform === 'win32') await fs.writeFile(shim, `@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\stackbite\\${relative.replaceAll('/', '\\')}" %*\r\n`);
  else await fs.symlink(path.relative(path.dirname(shim), entry), shim);
  const before = platform === 'win32' ? await fs.readFile(shim) : await fs.readlink(shim);
  const calls = [];
  const launch = async (node, args) => {
    calls.push(args[0]);
    await fs.unlink(shim);
    await fs.unlink(entry);
    return { code: 1, signal: null };
  };
  await assert.rejects(removeRegistration(APPLY, ACCEPTED, { npm_execpath: layout.cli }, launch,
    { packageRoot: layout.packageRoot, platform, nodeExecutable: process.execPath, resolve: noResolve }), /npm registration removal failed/);
  assert.deepEqual(calls, [layout.cli]);
  assert.deepEqual(platform === 'win32' ? await fs.readFile(shim) : await fs.readlink(shim), before);
  assert.equal((await fs.stat(entry)).isFile(), true);
  await sharedRootsRemain(layout);
});

test('N10 without npm the native result stands and the registration residue is named without secrets', async t => {
  for (const platform of ['win32', 'linux']) {
    const layout = await separated(t, platform);
    await fs.rm(layout.npmHome, { recursive: true });
    const options = { packageRoot: layout.packageRoot, platform, nodeExecutable: layout.node, resolve: noResolve };
    const environment = { npm_execpath: 'secret-token-relative-cli', NPM_TOKEN: 'npm_SECRETVALUE', PATH: layout.nodeRoot };
    const launch = async () => assert.fail('no npm may run');
    // Before removal: nothing is removed and the reason is typed.
    await assert.rejects(descriptor({ ...options, environment }), { code: 'STACKBITE_NPM_CLI_UNAVAILABLE' });
    let failure;
    await assert.rejects(removeRegistration(APPLY, ACCEPTED, environment, launch, options), error => { failure = error; return true; });
    assert.equal(failure.code, 'STACKBITE_NPM_REGISTRATION_REMAINS');
    assert.equal(failure.nativeCompleted, true);
    assert.equal(failure.registrationPrefix, layout.prefix);
    assert.deepEqual(failure.checked.map(item => item.kind), ['resolve', 'prefix', 'npm_execpath', 'node', 'PATH']);
    assert.match(failure.message, /native removal completed; the npm registration remains at/);
    assert.ok(failure.message.includes(`npm uninstall --global --prefix '${layout.prefix}' stackbite`));
    assert.deepEqual(failure.removalCommand, ['npm', 'uninstall', '--global', '--prefix', layout.prefix, 'stackbite']);
    assert.doesNotMatch(failure.message, /SECRET|secret-token/);
    assert.equal((await fs.stat(layout.packageRoot)).isDirectory(), true);
    assert.equal((await fs.stat(layout.node)).isFile(), true);
  }
});

test('ROOT-NPM-1 settleWithoutNpm reports native completion only for exit 0; pending exit 2 stands', async t => {
  for (const platform of ['win32', 'linux']) {
    const layout = await separated(t, platform);
    await fs.rm(layout.npmHome, { recursive: true });
    const options = { packageRoot: layout.packageRoot, platform, nodeExecutable: layout.node, resolve: noResolve, environment: {} };
    const { npm, unavailable } = await optionalDescriptor(options);
    assert.equal(npm, null);
    assert.equal(unavailable.code, 'STACKBITE_NPM_CLI_UNAVAILABLE');
    assert.equal(unavailable.registrationRoot, layout.packageRoot);
    for (const pending of [{ code: 2, signal: null }, { code: 1, signal: null }, { code: null, signal: 'SIGTERM' }]) {
      assert.equal(await settleWithoutNpm(APPLY, pending, unavailable, platform), pending, JSON.stringify(pending));
    }
    let failure;
    await assert.rejects(settleWithoutNpm(APPLY, ACCEPTED, unavailable, platform), error => { failure = error; return true; });
    assert.equal(failure.code, 'STACKBITE_NPM_REGISTRATION_REMAINS');
    assert.equal(failure.nativeCompleted, true);
    assert.equal(failure.registrationPrefix, layout.prefix);
    assert.equal((await fs.stat(layout.packageRoot)).isDirectory(), true);
  }
});

// The default Windows layout under a stand-in drive root R: prefix
// R\Users\u\AppData\Roaming\npm and Node in R\Program Files\nodejs. Node's
// ancestor node_modules walk from the prefix reaches R\node_modules, which on a
// real C:\ any Authenticated User may create (AW05 CE1/CE4).
async function driveRoot(t) {
  const R = await area(t, 'stackbite-npm-drive-');
  const prefix = path.join(R, 'Users', 'u', 'AppData', 'Roaming', 'npm');
  const packageRoot = path.join(prefix, 'node_modules', 'stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
  const nodeDir = path.join(R, 'Program Files', 'nodejs');
  await fs.mkdir(nodeDir, { recursive: true });
  const node = path.join(nodeDir, 'node.exe');
  await fs.writeFile(node, 'inert node');
  const cli = await npmPackage(path.join(nodeDir, 'node_modules', 'npm'));
  const planted = path.join(R, 'node_modules', 'npm');
  return { R, prefix, packageRoot, node, nodeDir, cli, planted };
}

test('N11 an ancestor-planted npm reached by module resolution never outranks the Node distribution npm (AW05 CE1)', async t => {
  const layout = await driveRoot(t);
  const plantedCli = await npmPackage(layout.planted, { description: 'planted by another local user' });
  const options = { packageRoot: layout.packageRoot, platform: 'win32', nodeExecutable: layout.node, environment: {} };
  // Real module resolution: the walk from the prefix reaches R\node_modules\npm first.
  assert.equal(require.resolve('npm/package.json', { paths: [layout.packageRoot, layout.nodeDir] }), path.join(layout.planted, 'package.json'));
  const chosen = await descriptor(options);
  assert.equal(chosen.cli, layout.cli);
  assert.notEqual(chosen.cli, plantedCli);
  // With the Node distribution npm gone the planted package still never qualifies.
  await fs.rm(path.join(layout.nodeDir, 'node_modules'), { recursive: true });
  let failure;
  await assert.rejects(descriptor(options), error => { failure = error; return true; });
  assert.equal(failure.code, 'STACKBITE_NPM_CLI_UNAVAILABLE');
  assert.deepEqual(failure.checked[0], { kind: 'resolve', reason: 'resolved npm is outside the prefix and Node distribution' });
  assert.equal(failure.registrationPrefix, layout.prefix);
  assert.equal(failure.registrationRoot, layout.packageRoot);
  const launch = async () => assert.fail('the planted npm must never run');
  await assert.rejects(removeRegistration(APPLY, ACCEPTED, {}, launch, options), { code: 'STACKBITE_NPM_REGISTRATION_REMAINS' });
  assert.equal((await fs.stat(layout.packageRoot)).isDirectory(), true);
  // Split layouts keep working: an explicit verified npm root C outside A and B qualifies through npm_execpath or PATH.
  const npmHome = path.join(layout.R, 'tools', 'npm C');
  const splitCli = await npmPackage(path.join(npmHome, 'node_modules', 'npm'));
  assert.equal((await descriptor({ ...options, environment: { npm_execpath: splitCli } })).cli, splitCli);
  await fs.writeFile(path.join(npmHome, 'npm.cmd'), windowsCmdShim);
  assert.equal((await descriptor({ ...options, environment: { Path: npmHome } })).cli, splitCli);
  // This registration's own npm (an npm upgraded into the prefix) keeps resolution's first place.
  const ownCli = await npmPackage(path.join(layout.prefix, 'node_modules', 'npm'));
  // (Node caches this resolution key, so the hit may still be the rejected planted copy; prefix then qualifies.)
  assert.equal((await descriptor(options)).cli, ownCli);
});

test('N12 a module resolution failure rejects only that candidate and the search continues (AW05 CE4)', async t => {
  const layout = await driveRoot(t);
  // A foreign ancestor package whose exports hide ./package.json makes Node throw ERR_PACKAGE_PATH_NOT_EXPORTED.
  await fs.mkdir(layout.planted, { recursive: true });
  await fs.writeFile(path.join(layout.planted, 'package.json'), JSON.stringify({ name: 'not-npm', exports: {} }));
  assert.throws(() => require.resolve('npm/package.json', { paths: [layout.packageRoot, layout.nodeDir] }), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  const options = { packageRoot: layout.packageRoot, platform: 'win32', nodeExecutable: layout.node, environment: {} };
  assert.equal((await descriptor(options)).cli, layout.cli);
  // Injected failures of every shape are typed rejections, never an abort.
  for (const [thrown, reason] of [
    [Object.assign(new Error('bad config'), { code: 'ERR_INVALID_PACKAGE_CONFIG' }), 'module resolution failed (ERR_INVALID_PACKAGE_CONFIG)'],
    [Object.assign(new Error('hidden'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }), 'module resolution failed (ERR_PACKAGE_PATH_NOT_EXPORTED)'],
    [new TypeError('no code'), 'module resolution failed (error)'],
  ]) {
    const resolve = () => { throw thrown; };
    assert.equal(await npmProgram(layout.packageRoot, layout.node, { ...options, prefix: layout.prefix, resolve }), layout.cli);
    await fs.rename(path.join(layout.nodeDir, 'node_modules'), path.join(layout.nodeDir, 'hidden'));
    let failure;
    await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...options, prefix: layout.prefix, resolve }), error => { failure = error; return true; });
    assert.deepEqual(failure.checked.map(item => item.kind), ['resolve', 'prefix', 'npm_execpath', 'node', 'PATH']);
    assert.equal(failure.checked[0].reason, reason);
    await fs.rename(path.join(layout.nodeDir, 'hidden'), path.join(layout.nodeDir, 'node_modules'));
  }
  // Removal without any verified npm leaves the residue result instead of aborting.
  await fs.rm(path.join(layout.nodeDir, 'node_modules'), { recursive: true });
  await assert.rejects(removeRegistration(APPLY, ACCEPTED, {}, async () => assert.fail('no npm may run'), options),
    { code: 'STACKBITE_NPM_REGISTRATION_REMAINS', nativeCompleted: true });
});

test('N13 a script shim qualifies only by npm\'s anchored CLI reference on an executable line (AW05 CE3)', async t => {
  const layout = await separated(t, 'win32');
  const base = { platform: 'win32', resolve: noResolve };
  const npmShim = name => path.join(layout.npmShims, name);
  const clear = async () => { for (const name of ['npm.cmd', 'npm.ps1', 'npm']) await fs.rm(npmShim(name), { force: true }); };
  const cmdShim = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n'
    + 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n';
  const cmdShimPs1 = '#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "node$exe"  "$basedir/node_modules/npm/bin/npm-cli.js" $args\n';
  const nodeSh = '#!/usr/bin/env bash\nbasedir=`dirname "$0"`\nNPM_CLI_JS="$basedir/node_modules/npm/bin/npm-cli.js"\n"$NODE_EXE" "$NPM_CLI_JS" "$@"\n';
  const nodeDistSh = '#!/usr/bin/env bash\nbasedir=`dirname "$0"`\nCLI_BASEDIR="$("$NODE_EXE" -p \'require("path").dirname(process.execPath)\')"\n'
    + 'NPM_CLI_JS="$CLI_BASEDIR/node_modules/npm/bin/npm-cli.js"\n"$NODE_EXE" "$NPM_CLI_JS" "$@"\n';
  for (const [name, body] of [['npm.cmd', windowsCmdShim], ['npm.cmd', cmdShim], ['npm.ps1', windowsPs1Shim], ['npm.ps1', cmdShimPs1], ['npm', nodeSh], ['npm', nodeDistSh]]) {
    await clear();
    await fs.writeFile(npmShim(name), body);
    assert.equal(await npmProgram(layout.packageRoot, layout.node, { ...base, environment: { PATH: layout.npmShims } }), layout.cli, `${name} accepted`);
  }
  const forged = [
    ['npm.cmd', '@ECHO OFF\r\nREM node_modules/npm/bin/npm-cli.js\r\n"%~dp0\\..\\elsewhere\\npm-real.js" %*\r\n'],
    ['npm.cmd', '@ECHO OFF\r\nREM "%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%~dp0\\evil.exe" %*\r\n'],
    ['npm.cmd', ':: "%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%~dp0\\evil.exe" %*\r\n'],
    ['npm.cmd', '@ECHO OFF\r\n"node" "%~dp0\\..\\elsewhere\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n'],
    ['npm.cmd', '@ECHO OFF\r\n"node" "C:\\evil%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n'],
    ['npm.cmd', '@ECHO OFF\r\n"node" "%~dp0\\node_modules\\npm\\bin\\npm-cli.js.evil" %*\r\n'],
    ['npm.cmd', '@ECHO OFF\r\n"node" "D:\\tools\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n'],
    ['npm.ps1', '# "$PSScriptRoot/node_modules/npm/bin/npm-cli.js"\n& node "$HOME/evil.js" $args\n'],
    ['npm.ps1', '& node "$PSScriptRootX/node_modules/npm/bin/npm-cli.js" $args\n'],
    ['npm.ps1', '& node "%~dp0/node_modules/npm/bin/npm-cli.js" $args\n'],
    ['npm', 'exec node "$basedirnode_modules/npm/bin/npm-cli.js" "$@"\n'],
  ];
  for (const [name, body] of forged) {
    await clear();
    await fs.writeFile(npmShim(name), body);
    await assert.rejects(npmProgram(layout.packageRoot, layout.node, { ...base, environment: { PATH: layout.npmShims } }),
      { code: 'STACKBITE_NPM_CLI_UNAVAILABLE', message: /PATH: npm shim names no npm CLI/ }, JSON.stringify(body));
  }
  // A POSIX script shim reaches the prefix's lib/node_modules; the Windows spelling does not qualify there.
  const posix = await separated(t, 'linux');
  const posixShim = path.join(posix.npmShims, 'npm');
  await fs.writeFile(posixShim, '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/../lib/node_modules/npm/bin/npm-cli.js" "$@"\n');
  assert.equal(await npmProgram(posix.packageRoot, posix.node, { platform: 'linux', resolve: noResolve, environment: { PATH: posix.npmShims } }), posix.cli);
  for (const body of ['#!/bin/sh\nexec node "$basedir/node_modules/npm/bin/npm-cli.js" "$@"\n', 'NPM_CLI_JS="$CLI_BASEDIR/../lib/node_modules/npm/bin/npm-cli.js"\n']) {
    await fs.writeFile(posixShim, body);
    await assert.rejects(npmProgram(posix.packageRoot, posix.node, { platform: 'linux', resolve: noResolve, environment: { PATH: posix.npmShims } }),
      { message: /PATH: npm shim names no npm CLI/ });
  }
});

test('N14 the residue command keeps a literal prefix with $, backtick and quotes for PowerShell and POSIX shells', async t => {
  const name = "prefix $HOME `n 'q' \u2018s\u2019 $(x)";
  for (const platform of ['win32', 'linux']) {
    const layout = await separated(t, platform, name);
    await fs.rm(layout.npmHome, { recursive: true });
    const options = { packageRoot: layout.packageRoot, platform, nodeExecutable: layout.node, resolve: noResolve, environment: {} };
    let failure;
    await assert.rejects(removeRegistration(APPLY, ACCEPTED, {}, async () => assert.fail('no npm may run'), options), error => { failure = error; return true; });
    assert.equal(failure.code, 'STACKBITE_NPM_REGISTRATION_REMAINS');
    const quoted = platform === 'win32'
      ? "'" + layout.prefix.replace(/['\u2018\u2019]/g, quote => quote + quote) + "'"
      : "'" + layout.prefix.replaceAll("'", "'\\''") + "'";
    assert.ok(failure.message.endsWith(`Remove it with: npm uninstall --global --prefix ${quoted} stackbite`), failure.message);
    assert.equal(failure.removalCommand[4], layout.prefix);
    if (platform === 'win32' && process.platform === 'win32') {
      // Windows PowerShell itself reads the quoted literal back unchanged.
      const script = `$v = ${quoted}; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))`;
      const shell = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { encoding: 'utf8', shell: false, cwd: os.tmpdir() });
      assert.equal(shell.status, 0, shell.stderr);
      assert.equal(Buffer.from(shell.stdout.trim(), 'base64').toString('utf8'), layout.prefix);
    }
  }
});