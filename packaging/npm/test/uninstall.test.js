'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { main } = require('./fixtures').bootstrap;
const { fixture, publishFixture } = require('./fixtures');
const { registration, explicitApply, descriptor, registrationOnly, npmProgram } = require('../lib/uninstall-registration');
const { EventEmitter } = require('node:events');

test('uninstall and delete never download a missing runtime', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-uninstall-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = path.join(root, 'missing');
  const sample = fixture();
  for (const command of ['uninstall', 'delete']) {
    await assert.rejects(main([command, '--all', '--apply'], { manifest: sample.manifest,
      platform: 'linux', arch: 'x64', glibcVersionRuntime: '2.28', cache, runtime: path.join(root, 'missing-runtime'),
      downloadImpl: async () => { assert.fail('removal downloaded a runtime'); } }), /not cached/);
  }
  await assert.rejects(fs.stat(cache), { code: 'ENOENT' });
});

async function registered(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-registration-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const prefix = path.join(root, 'literal prefix & spaces');
  const packageRoot = path.join(prefix, 'node_modules', 'stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'stackbite' }));
  return { prefix, packageRoot };
}

test('with nothing native installed npm removes this exact global registration without scripts or network', async t => {
  const { prefix, packageRoot } = await registered(t);
  const area = path.dirname(prefix), calls = [];
  const environment = { HOME: path.join(area, 'home'), USERPROFILE: path.join(area, 'home'), LOCALAPPDATA: path.join(area, 'local') };
  const launch = async (...args) => { calls.push(args); await fs.rm(packageRoot, { recursive: true }); return { code: 0, signal: null }; };
  const options = { packageRoot, platform: 'win32', npmCli: 'inert-npm-cli.js', nodeExecutable: 'inert-node' };
  assert.deepEqual(await registrationOnly(['uninstall', '--all', '--apply'], environment, launch, options), { code: 0, signal: null });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'inert-node');
  assert.deepEqual(calls[0][1], ['inert-npm-cli.js', 'uninstall', '--global', '--prefix', prefix,
    'stackbite', '--ignore-scripts', '--offline', '--no-audit', '--no-fund']);
  assert.equal(calls[0][2].npm_config_update_notifier, 'false');
  await assert.rejects(fs.stat(packageRoot), { code: 'ENOENT' });
});

test('an npm that leaves the package, or none at all, names the package and the command that removes it', async t => {
  const { prefix, packageRoot } = await registered(t);
  const area = path.dirname(prefix);
  const environment = { HOME: path.join(area, 'home'), USERPROFILE: path.join(area, 'home'), LOCALAPPDATA: path.join(area, 'local') };
  const residue = { code: 'STACKBITE_NPM_REGISTRATION_REMAINS', registrationPrefix: prefix };
  await assert.rejects(registrationOnly(['uninstall'], environment, async () => ({ code: 1, signal: null }),
    { packageRoot, platform: 'win32', npmCli: 'inert-npm-cli.js', nodeExecutable: 'inert-node' }),
  { ...residue, message: /npm did not remove the package\. Remove it with: npm uninstall --global --prefix / });
  const node = path.join(area, 'bare', 'node.exe');
  await fs.mkdir(path.dirname(node));
  await fs.writeFile(node, 'inert node without npm');
  await assert.rejects(registrationOnly(['uninstall'], environment, () => assert.fail('no npm to run'),
    { packageRoot, platform: 'win32', nodeExecutable: node }),
  { ...residue, message: /No verified npm CLI was found \(checked prefix: absent, node: absent\)/ });
  assert.equal((await fs.stat(packageRoot)).isDirectory(), true);
});

test('npm is the one in the registration prefix or beside this Node, and only by its own metadata', async t => {
  const { prefix } = await registered(t);
  const area = path.dirname(prefix), node = path.join(area, 'dist', 'node.exe');
  const place = async (root, metadata = { name: 'npm', version: '11.0.0', bin: { npm: 'bin/npm-cli.js' } }) => {
    await fs.mkdir(path.join(root, 'bin'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify(metadata));
    await fs.writeFile(path.join(root, 'bin', 'npm-cli.js'), '// inert');
    return fs.realpath(path.join(root, 'bin', 'npm-cli.js'));
  };
  await fs.mkdir(path.dirname(node));
  await fs.writeFile(node, 'inert');
  const beside = await place(path.join(area, 'dist', 'node_modules', 'npm'));
  assert.equal(await npmProgram(node, { platform: 'win32', prefix }), beside);
  const own = await place(path.join(prefix, 'node_modules', 'npm'));
  assert.equal(await npmProgram(node, { platform: 'win32', prefix }), own);
  for (const metadata of [{ name: 'not-npm', version: '1.0.0', bin: { npm: 'bin/npm-cli.js' } },
    { name: 'npm', version: '11.0.0', bin: { npm: 'elsewhere.js' } }]) {
    await place(path.join(prefix, 'node_modules', 'npm'), metadata);
    await place(path.join(area, 'dist', 'node_modules', 'npm'), metadata);
    await assert.rejects(npmProgram(node, { platform: 'win32', prefix }),
      { code: 'STACKBITE_NPM_CLI_UNAVAILABLE', message: /prefix: npm metadata mismatch, node: npm metadata mismatch/ });
  }
});

test('previews never invoke npm; source and npx registrations remain', async t => {
  const { packageRoot, prefix } = await registered(t);
  const launch = async () => assert.fail('npm must not run');
  for (const argv of [['delete', '--preview'], ['uninstall', '--preview'], ['uninstall', '--all', '--apply', '--help']]) {
    assert.equal(await registrationOnly(argv, {}, launch, { packageRoot, platform: 'win32' }), null);
  }
  assert.equal(await registration(path.join(prefix, 'source')), null);
  const npx = path.join(prefix, '_npx', 'hash', 'node_modules', 'stackbite');
  await fs.mkdir(npx, { recursive: true });
  await fs.writeFile(path.join(npx, 'package.json'), '{"name":"stackbite"}');
  assert.equal(await registration(npx), null);
  await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"unrelated"}');
  await assert.rejects(registration(packageRoot, 'win32'), /Foreign npm/);
});

test('Linux global lib prefix is exact and project-local registration is retained', async t => {
  const { prefix, packageRoot } = await registered(t);
  const linux = path.join(prefix, 'lib', 'node_modules', 'stackbite');
  await fs.mkdir(linux, { recursive: true });
  await fs.writeFile(path.join(linux, 'package.json'), '{"name":"stackbite"}');
  assert.equal(await registration(linux, 'linux'), prefix);
  assert.equal(await registration(packageRoot, 'linux'), null);
  await fs.writeFile(path.join(prefix, 'package.json'), '{"name":"user-project"}');
  assert.equal(await registration(packageRoot, 'win32'), null);
});

test('default uninstall aliases and compatible flags express intent; previews never do', () => {
  for (const args of [['uninstall'], ['delete'], ['uninstall', '--yes'], ['delete', '--json', '--apply'],
    ['uninstall', '--keep-data'], ['uninstall', '--all', '--apply']]) assert.equal(explicitApply(args), true);
  for (const args of [['delete', '--preview'], ['uninstall', '--help'], ['uninstall', '--bogus'],
    ['uninstall', '--all', '--keep-data'], ['uninstall', '--resume'], ['uninstall', '--release-partial']]) assert.equal(explicitApply(args), false);
});

test('npm descriptor is exact, resolves executable paths and never claims a source registration', async t => {
  const { prefix, packageRoot } = await registered(t);
  const node = path.join(prefix, 'inert-node'), cli = path.join(prefix, 'inert-npm-cli.js');
  await fs.writeFile(node, 'inert'); await fs.writeFile(cli, 'inert');
  assert.deepEqual(await descriptor({ packageRoot, platform: 'win32', nodeExecutable: node, npmCli: cli }),
    { root: packageRoot, prefix, node: await fs.realpath(node), cli: await fs.realpath(cli) });
  assert.equal(await descriptor({ packageRoot: path.join(prefix, 'source'), platform: 'win32' }), null);
  await fs.mkdir(path.join(packageRoot,'.git'));
  await assert.rejects(descriptor({ packageRoot, platform:'win32',nodeExecutable:node,npmCli:cli }), /Source npm package preserved/);
});

async function freshRegistration(t, platform = process.platform) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-registration-only-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const prefix = path.join(root, '.nvm', 'versions', 'node', 'v22.23.2'), home = path.join(root, 'home');
  const packageRoot = path.join(prefix, platform === 'win32' ? 'node_modules' : 'lib/node_modules', 'stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.mkdir(path.join(root, '.nvm', '.git'));
  await fs.writeFile(path.join(root, '.nvm', 'foreign-source'), 'nvm source');
  await fs.mkdir(path.join(path.dirname(packageRoot), 'unrelated'));
  await fs.writeFile(path.join(path.dirname(packageRoot), 'unrelated', 'package.json'), '{"name":"unrelated"}');
  await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
  const environment = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(root, 'local'),
    XDG_DATA_HOME: path.join(root, 'data'), XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CACHE_HOME: path.join(root, 'cache'), STACKBITE_STATE_DIR: path.join(root, 'custom'),
    PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || ''),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  return { root, prefix, packageRoot, environment };
}

function installRoot(environment, platform = process.platform) {
  const home = environment.USERPROFILE || environment.HOME;
  return path.join(platform === 'win32' ? environment.LOCALAPPDATA || home
    : environment.XDG_DATA_HOME || path.join(environment.HOME || home, '.local', 'share'),
    platform === 'win32' ? 'Stackbite' : 'stackbite');
}

async function prepare(environment, bytes = '', platform = process.platform) {
  const root = installRoot(environment, platform), file = path.join(root, '.stackbite-update', 'update.lock');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  return { root, file };
}

test('Windows preparation fallback uses the publisher USERPROFILE when HOME differs', async t => {
  const { root: area, packageRoot, environment } = await freshRegistration(t, 'win32');
  delete environment.LOCALAPPDATA;
  environment.HOME = path.join(area, 'different-home');
  await fs.mkdir(environment.HOME);
  await fs.writeFile(path.join(environment.HOME, 'sentinel'), 'foreign home');
  const { root } = await prepare(environment, '', 'win32');
  assert.deepEqual(await require('../lib/uninstall-registration').registrationOnly(['uninstall'], environment,
    async () => { await fs.rm(packageRoot, { recursive: true }); return { code: 0, signal: null }; },
    { packageRoot, platform: 'win32', nodeExecutable: process.execPath, npmCli: path.join(area, 'inert-npm.js') }), { code: 0, signal: null });
  await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(environment.HOME, 'sentinel'), 'utf8'), 'foreign home');
});

for (const kind of ['npm-cache', 'locator-cache']) {
  test(`Windows fallback no-runtime proof preserves existing payload (${kind})`, async t => {
    const { root: area, packageRoot, environment } = await freshRegistration(t, 'win32');
    delete environment.LOCALAPPDATA;
    const { file } = await prepare(environment, '', 'win32');
    const profile = environment.USERPROFILE;
    const locations = {
      'npm-cache': path.join(profile, 'AppData/Local/Stackbite/cache'),
      'locator-cache': path.join(profile, 'Stackbite/cache')
    };
    const payload = path.join(locations[kind], 'retained-runtime');
    await fs.mkdir(path.dirname(payload), { recursive: true });
    await fs.writeFile(payload, 'owned or unknown payload remains');
    assert.equal(await require('../lib/uninstall-registration').registrationOnly(['uninstall'], environment,
      () => assert.fail('existing payload authorized npm-only removal'),
      { packageRoot, platform: 'win32', nodeExecutable: process.execPath, npmCli: path.join(area, 'inert-npm.js') }), null);
    assert.equal(await fs.readFile(payload, 'utf8'), 'owned or unknown payload remains');
    assert.equal(await fs.readFile(file, 'utf8'), '');
    assert.equal(JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')).name, 'stackbite');
  });
}

for (const kind of ['bytes', 'oversized', 'file-redirect', 'root-redirect', 'control-redirect',
  'unknown-control', 'locator', 'native-claim', 'manifest', 'runtime', 'custom-state']) {
  test(`preparation-only removal preserves unsafe or nonempty installation (${kind})`, async t => {
    const { root: area, packageRoot, environment } = await freshRegistration(t);
    const { root, file } = await prepare(environment);
    const options = { packageRoot, platform: process.platform, nodeExecutable: process.execPath, npmCli: path.join(area, 'inert-npm.js') };
    const foreign = path.join(area, 'foreign');
    await fs.mkdir(foreign);
    await fs.writeFile(path.join(foreign, 'sentinel'), 'foreign project');
    if (kind === 'bytes') await fs.writeFile(file, 'x');
    else if (kind === 'oversized') await fs.writeFile(file, 'unknown');
    else if (kind === 'file-redirect') {
      await fs.unlink(file);
      await fs.symlink(foreign, file, process.platform === 'win32' ? 'junction' : 'file');
    } else if (['root-redirect', 'control-redirect'].includes(kind)) {
      const location = kind === 'root-redirect' ? root : path.dirname(file);
      await fs.rename(location, path.join(foreign, 'original'));
      await fs.symlink(path.join(foreign, 'original'), location, process.platform === 'win32' ? 'junction' : 'dir');
    } else if (kind === 'unknown-control') await fs.writeFile(path.join(path.dirname(file), 'foreign'), 'unknown');
    else if (kind === 'custom-state') { await fs.mkdir(environment.STACKBITE_STATE_DIR); await fs.writeFile(path.join(environment.STACKBITE_STATE_DIR, 'owned'), 'state'); }
    else {
      const names = { locator: 'default-install.json',
        'native-claim': '.stackbite-native-claim.json', manifest: 'native-executable-assets.json', runtime: 'stackbite' };
      await fs.writeFile(path.join(root, names[kind]), 'existing artifact');
    }
    const result = await require('../lib/uninstall-registration').registrationOnly(['uninstall'], environment,
      () => assert.fail('unsafe preparation invoked npm'), options);
    assert.equal(result, null);
    assert.ok(await fs.lstat(file));
    assert.ok(await fs.lstat(packageRoot));
    assert.equal(await fs.readFile(path.join(foreign, 'sentinel'), 'utf8'), 'foreign project');
  });
}

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`fresh ${platform} npm-only uninstall removes exact registration without runtime, journal or download`, async t => {
    const { root, prefix, packageRoot, environment } = await freshRegistration(t, platform);
    const { EventEmitter } = require('node:events');
    const calls = [];
    const result = await main(['uninstall'], { manifest: fixture(platform).manifest, platform, arch: platform === 'darwin' ? 'arm64' : 'x64',
      glibcVersionRuntime: '2.28', packageRoot, environment, cache: path.join(root, 'missing-cache'),
      nodeExecutable: process.execPath, npmCli: path.join(root, 'inert-npm-cli.js'),
      downloadImpl: async () => assert.fail('npm-only uninstall downloaded a runtime'),
      spawnImpl: (exe, args) => { calls.push([exe,args]); const child = new EventEmitter();
        queueMicrotask(async () => { await fs.rm(packageRoot,{ recursive:true }); child.emit('exit',4,null); }); return child; } });
    assert.deepEqual(result,{ code:0,signal:null });
    assert.equal(calls.length,1); assert.equal(calls[0][1][4],prefix);
    await assert.rejects(fs.stat(packageRoot),{code:'ENOENT'});
    await assert.rejects(fs.stat(path.join(root,'missing-cache')),{code:'ENOENT'});
  });
}

test('registration-only proof refuses existing canonical, custom state and preview', async t => {
  const { registrationOnly } = require('../lib/uninstall-registration');
  const { root,packageRoot,environment } = await freshRegistration(t,'linux');
  const options={packageRoot,platform:'linux',nodeExecutable:process.execPath,npmCli:path.join(root,'inert-npm.js')};
  const launch=async()=>assert.fail('existing data must retain the ordinary npm command');
  const cases=[path.join(environment.XDG_DATA_HOME,'stackbite','default-install.json'),
    path.join(environment.STACKBITE_STATE_DIR,'custom-owned'),
    path.join(environment.XDG_STATE_HOME,'stackbite','foreign-unknown')];
  for(const file of cases){await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'retained');
    assert.equal(await registrationOnly(['uninstall'],environment,launch,options),null);await fs.unlink(file);}
  assert.equal(await registrationOnly(['uninstall','--preview'],environment,launch,options),null);
  assert.equal((await fs.stat(packageRoot)).isDirectory(),true);
});

const LEGACY = { stackbite: 'packaging/npm/bin/stackbite.js' };
const PAIR = { ...LEGACY, 'stackbite-room': 'packaging/npm/bin/stackbite-room.js' };

test('the POSIX stackbite-room link is owned only for the exact declared pair', { skip: process.platform === 'win32' }, async t => {
  const { ownCommandLink } = require('../lib/bootstrap/layout-link');
  for (const [bin, target, owned] of [[PAIR, 'stackbite-room', true], [PAIR, 'stackbite', false], [LEGACY, 'stackbite-room', false],
    [{ ...PAIR, other: 'other.js' }, 'stackbite-room', false]]) {
    const { prefix, packageRoot } = await freshRegistration(t, 'linux');
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'stackbite', bin }));
    await fs.mkdir(path.join(packageRoot, 'packaging/npm/bin'), { recursive: true });
    for (const name of ['stackbite', 'stackbite-room']) await fs.writeFile(path.join(packageRoot, 'packaging/npm/bin', name + '.js'), '');
    const link = path.join(prefix, 'bin/stackbite-room');
    await fs.mkdir(path.dirname(link));
    await fs.symlink(`../lib/node_modules/stackbite/packaging/npm/bin/${target}.js`, link);
    assert.equal(await ownCommandLink(link, packageRoot, 'linux'), owned);
  }
});

async function cachedWithoutNpm(t) {
  const area = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-npm-absent-')));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const prefix = path.join(area, "prefix $HOME `x 'q'");
  const packageRoot = path.join(prefix, 'lib', 'node_modules', 'stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), '{"name":"stackbite"}');
  const node = path.join(area, 'node A', 'bin', 'node');
  await fs.mkdir(path.dirname(node), { recursive: true });
  await fs.writeFile(node, 'inert node without npm');
  const sample = fixture('linux'), calls = [];
  let exit = { code: 0, signal: null }, during = async () => {};
  const options = { manifest: sample.manifest, platform: 'linux', arch: 'x64', glibcVersionRuntime: '2.28',
    cache: path.join(area, 'cache'), runtime: path.join(area, 'cache'), publishImpl: publishFixture,
    packageRoot, nodeExecutable: node, environment: { PATH: path.join(area, 'empty') }, progress: () => {},
    downloadImpl: async (spec, target) => fs.writeFile(target, sample.bytes, { flag: 'wx' }),
    spawnImpl(executable, args, spawnOptions) {
      calls.push({ executable, args, environment: spawnOptions.env });
      const child = new EventEmitter();
      queueMicrotask(async () => { await during(); child.emit('exit', exit.code, exit.signal); });
      return child;
    } };
  return { area, prefix, packageRoot, options, calls, setExit: value => { exit = value; }, setDuring: value => { during = value; } };
}

test('without npm a cached product still launches and removes natively; the registration residue keeps its next action', async t => {
  const c = await cachedWithoutNpm(t);
  assert.deepEqual(await main(['--status'], c.options), { code: 0, signal: null });
  assert.equal(c.calls.length, 1);
  assert.deepEqual(c.calls[0].args, ['--status']);
  assert.equal(Object.hasOwn(c.calls[0].environment, 'STACKBITE_NPM_REGISTRATION'), false);
  let failure;
  await assert.rejects(main(['uninstall', '--all', '--apply'], c.options), error => { failure = error; return true; });
  assert.equal(c.calls.length, 2);
  assert.equal(c.calls[1].executable, c.calls[0].executable);
  assert.deepEqual(c.calls[1].args, ['uninstall', '--all', '--apply']);
  assert.equal(Object.hasOwn(c.calls[1].environment, 'STACKBITE_NPM_REGISTRATION'), false);
  assert.equal(failure.code, 'STACKBITE_NPM_REGISTRATION_REMAINS');
  assert.equal(failure.nativeCompleted, true);
  assert.equal(failure.registrationPrefix, c.prefix);
  assert.match(failure.message, /^Stackbite native removal completed; the npm registration remains at /);
  assert.ok(failure.message.endsWith(`Remove it with: npm uninstall --global --prefix '${c.prefix.replaceAll("'", "'\\''")}' stackbite`), failure.message);
  assert.equal((await fs.stat(c.packageRoot)).isDirectory(), true);
  for (const code of [1, null]) {
    c.setExit({ code, signal: code === null ? 'SIGTERM' : null });
    assert.deepEqual(await main(['uninstall', '--all', '--apply'], c.options), { code, signal: code === null ? 'SIGTERM' : null });
  }
  c.setExit({ code: 0, signal: null });
  assert.deepEqual(await main(['uninstall', '--preview'], c.options), { code: 0, signal: null });
  c.setDuring(() => fs.rm(c.packageRoot, { recursive: true }));
  assert.deepEqual(await main(['uninstall', '--all', '--apply'], c.options), { code: 0, signal: null });
});

test('without npm a pending native removal (exit 2) stays pending and never claims completion', async t => {
  const c = await cachedWithoutNpm(t);
  assert.deepEqual(await main(['--status'], c.options), { code: 0, signal: null });
  c.setExit({ code: 2, signal: null });
  for (const argv of [['uninstall', '--all', '--apply'], ['uninstall'], ['delete', '--yes']]) {
    let outcome, failure;
    try { outcome = await main(argv, c.options); } catch (error) { failure = error; }
    assert.equal(failure, undefined, `${argv.join(' ')}: ${failure?.message} nativeCompleted=${failure?.nativeCompleted}`);
    assert.deepEqual(outcome, { code: 2, signal: null });
    assert.equal(Object.hasOwn(c.calls.at(-1).environment, 'STACKBITE_NPM_REGISTRATION'), false);
    assert.equal((await fs.stat(path.join(c.packageRoot, 'package.json'))).isFile(), true);
  }
  c.setExit({ code: 0, signal: null });
  await assert.rejects(main(['uninstall'], c.options),
    { code: 'STACKBITE_NPM_REGISTRATION_REMAINS', nativeCompleted: true, message: /^Stackbite native removal completed;/ });
});

test('a verified npm still reaches native removal as the descriptor; other registration refusals still stop', async t => {
  const c = await cachedWithoutNpm(t);
  const npmRoot = path.join(c.area, 'node A', 'lib', 'node_modules', 'npm');
  await fs.mkdir(path.join(npmRoot, 'bin'), { recursive: true });
  await fs.writeFile(path.join(npmRoot, 'package.json'), JSON.stringify({ name: 'npm', version: '11.0.0', bin: { npm: 'bin/npm-cli.js' } }));
  await fs.writeFile(path.join(npmRoot, 'bin', 'npm-cli.js'), '// inert');
  const options = c.options;
  assert.deepEqual(await main(['--status'], options), { code: 0, signal: null });
  assert.deepEqual(await main(['uninstall', '--all', '--apply'], options), { code: 0, signal: null });
  assert.equal(c.calls[0].environment.STACKBITE_NPM_REGISTRATION, c.calls[1].environment.STACKBITE_NPM_REGISTRATION);
  assert.deepEqual(JSON.parse(c.calls[1].environment.STACKBITE_NPM_REGISTRATION),
    { root: c.packageRoot, prefix: c.prefix, node: c.options.nodeExecutable, cli: path.join(npmRoot, 'bin', 'npm-cli.js') });
  await fs.writeFile(path.join(c.packageRoot, 'package.json'), '{"name":"unrelated"}');
  await assert.rejects(main(['--status'], c.options), /Foreign npm package registration preserved/);
  assert.equal(c.calls.length, 2);
});
