'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const common = require('../lib/common');
const hashed = [];
const originalHash = common.hashFile;
common.hashFile = (file, ...rest) => { hashed.push(file); return originalHash(file, ...rest); };
const { main, releaseSpec, ensureBinary } = require('./fixtures').bootstrap;
const { download } = require('../lib/download');
const { fixture, publishFixture, area: makeArea, installImage, writeLocator: makeLocator } = require('./fixtures');

const platform = process.platform;
const ID = 'c'.repeat(32);

const area = (t, leaves = {}) => makeArea(t, 'sb68-', leaves);
const writeLocator = (root, home, state, extra = {}) => makeLocator(root, home, state, ID, extra);
function engine(counter, maintain = async () => {}) {
  return (executable, argv, config) => {
    const child = new EventEmitter();
    if (argv[0] === '--record-install') {
      counter.maintenance.push({ executable, argv, home: config.env.STACKBITE_HOME });
      maintain(executable, argv, config.env).then(() => child.emit('exit', 0, null), error => child.emit('error', error));
    } else {
      counter.launches.push({ executable, argv, config });
      process.nextTick(() => child.emit('exit', 0, null));
    }
    return child;
  };
}
function options(c, value, counter, extra = {}) {
  const effectivePlatform = extra.platform ?? platform;
  const defaultArch = effectivePlatform === 'darwin' ? 'arm64' : 'x64';
  return { manifest: value.manifest, platform, arch: defaultArch, environment: c.environment, progress: () => {},
    stdout: { write: () => {} }, stderr: { write: () => {} },
    downloadImpl: async (spec, archive) => { counter.downloads++; await fs.writeFile(archive, value.bytes, { flag: 'wx' }); },
    spawnImpl: engine(counter), ...extra };
}
const counters = () => ({ downloads: 0, maintenance: [], launches: [] });
const executableName = platform === 'win32' ? 'stackbite.exe' : 'stackbite';

test('locator-selected custom home of the exact pin runs in place on cold and warm entries', async t => {
  const c = await area(t), value = fixture(platform), counter = counters();
  const home = await installImage(value, path.join(c.directory, 'portable', 'stackbite'));
  const locator = await writeLocator(c.root, home, path.join(c.directory, 'state'));
  const before = await fs.readFile(locator);
  for (let run = 0; run < 3; run++) {
    assert.deepEqual(await main(['room', 'two words'], options(c, value, counter)), { code: 0, signal: null });
  }
  assert.equal(counter.downloads, 0);
  assert.deepEqual(counter.maintenance, []);
  assert.equal(counter.launches.length, 3);
  for (const launch of counter.launches) {
    assert.equal(launch.executable, path.join(home, executableName));
    assert.deepEqual(launch.argv, ['room', 'two words']);
    assert.equal(launch.config.env.STACKBITE_HOME, home);
    assert.equal(launch.config.cwd, undefined);
    assert.equal(launch.config.shell, false);
  }
  for (const argv of [['setup'], ['setup', '--check']]) {
    assert.deepEqual(await main(argv, options(c, value, counter)), { code: 0, signal: null });
  }
  assert.equal(counter.downloads, 0);
  assert.deepEqual(await fs.readFile(locator), before);
  await assert.rejects(fs.lstat(c.app), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(c.environment.XDG_CACHE_HOME), { code: 'ENOENT' });
});

test('cold --help/--version still answer from the pin without starting the selected image', async t => {
  const c = await area(t), value = fixture(platform), counter = counters(), printed = [];
  const home = await installImage(value, path.join(c.directory, 'portable'));
  await writeLocator(c.root, home, path.join(c.directory, 'state'));
  await main(['--version'], options(c, value, counter, { stdout: { write: text => printed.push(text) } }));
  assert.equal(printed.join(''), `Stackbite ${value.manifest.version} (${value.manifest.commit})\n`);
  assert.equal(counter.launches.length + counter.maintenance.length + counter.downloads, 0);
});

test('one shared explicit runtime serves two host environment variants without download or copy', async t => {
  const c = await area(t), value = fixture(platform), counter = counters();
  const shared = await installImage(value, path.join(c.directory, 'nfs', 'stackbite-runtime'));
  const locator = await writeLocator(c.root, path.join(c.directory, 'gone'), path.join(c.directory, 'state'));
  const before = await fs.readFile(locator);
  const hosts = [
    { ...c.environment, STACKBITE_HOME: shared, XDG_CACHE_HOME: path.join(c.directory, 'hostA-cache'), PATH: 'hostA' },
    { ...c.environment, STACKBITE_HOME: shared, XDG_CACHE_HOME: path.join(c.directory, 'hostB-cache'), PATH: 'hostB' },
  ];
  for (let run = 0; run < 4; run++) {
    const environment = hosts[run % 2];
    await main(['room', 'list'], options(c, value, counter, { environment, cache: undefined }));
  }
  assert.equal(counter.downloads, 0);
  assert.deepEqual(counter.maintenance, []);
  assert.deepEqual(counter.launches.map(launch => [launch.executable, launch.config.env.PATH]), [
    [path.join(shared, executableName), 'hostA'], [path.join(shared, executableName), 'hostB'],
    [path.join(shared, executableName), 'hostA'], [path.join(shared, executableName), 'hostB']]);
  assert.deepEqual(await fs.readFile(locator), before);
  await assert.rejects(fs.lstat(c.app), { code: 'ENOENT' });
});

test('another version, platform or pin is never executed; the pinned release is installed instead', async t => {
  for (const changes of [{ version: '0.0.1' }, { platform: 'other-platform' }, { commit: 'b'.repeat(40) }]) {
    const c = await area(t), value = fixture(platform), other = fixture(platform, changes), counter = counters();
    const explicit = await installImage(other, path.join(c.directory, 'explicit'));
    const selected = await installImage(other, path.join(c.directory, 'selected'));
    await writeLocator(c.root, selected, path.join(c.directory, 'state'));
    const publications = [];
    const publishImpl = async (payload, target, spec, settings) => {
      publications.push({ payload, target, existing: settings.existing });
      return publishFixture(payload, target, spec, settings);
    };
    await main(['--status'], options(c, value, counter, { publishImpl,
      environment: { ...c.environment, STACKBITE_HOME: explicit } }));
    assert.equal(counter.downloads, 1, JSON.stringify(changes));
    assert.equal(counter.launches.length, 1);
    const executable = counter.launches[0].executable;
    assert.ok(executable.startsWith(c.app + path.sep), executable);
    assert.ok(![explicit, selected].some(home => executable.startsWith(home)));
    assert.deepEqual(publications.map(item => [item.target.startsWith(c.app + path.sep), item.existing]), [[true, false]]);
  }
});

test('a damaged image of this release fails before exec and is not replaced by a download', async t => {
  for (const binding of ['locator', 'explicit']) {
    const c = await area(t), value = fixture(platform), counter = counters();
    const home = await installImage(value, path.join(c.directory, 'portable'));
    await fs.writeFile(path.join(home, 'runtime', 'owned.txt'), 'changed');
    await writeLocator(c.root, binding === 'locator' ? home : path.join(c.directory, 'gone'), path.join(c.directory, 'state'));
    const environment = binding === 'explicit' ? { ...c.environment, STACKBITE_HOME: home } : c.environment;
    await assert.rejects(main(['--status'], options(c, value, counter, { environment })), /SHA-256 mismatch: runtime\/owned.txt/);
    assert.equal(counter.downloads + counter.launches.length + counter.maintenance.length, 0);
    await assert.rejects(fs.lstat(c.app), { code: 'ENOENT' });
  }
});

test('a removal in progress for the installation cannot be resurrected through the selected image', async t => {
  const c = await area(t), value = fixture(platform), counter = counters();
  const home = await installImage(value, path.join(c.directory, 'portable'));
  await writeLocator(c.root, home, path.join(c.directory, 'state'));
  await fs.writeFile(path.join(c.root, '.stackbite-uninstall.json'), JSON.stringify({ schema: 'stackbite.uninstall.v1',
    phase: 'stopped', install_identity: { root: c.root, incarnation: ID } }));
  await assert.rejects(main(['--status'], options(c, value, counter)), /removal is in progress/);
  assert.equal(counter.downloads + counter.launches.length + counter.maintenance.length, 0);
});

test('an explicit XDG data root switch without a binding stays a distinct installation', async t => {
  const c = await area(t), value = fixture('linux'), counter = counters();
  const root = path.join(c.environment.XDG_DATA_HOME, 'stackbite');
  const home = await installImage(value, path.join(c.directory, 'portable'));
  const locator = await writeLocator(root, home, path.join(c.directory, 'state'));
  const before = await fs.readFile(locator);
  const linux = { platform: 'linux', glibcVersionRuntime: '2.28', publishImpl: publishFixture };
  const switched = { ...c.environment, XDG_DATA_HOME: path.join(c.directory, 'other-data') };
  await main(['--status'], options(c, value, counter, { ...linux, environment: switched }));
  assert.equal(counter.downloads, 1);
  assert.ok(counter.launches[0].executable.startsWith(path.join(switched.XDG_DATA_HOME, 'stackbite', 'app') + path.sep));
  await main(['--status'], options(c, value, counter, linux));
  assert.equal(counter.downloads, 1);
  assert.equal(counter.launches[1].executable, path.join(home, 'stackbite'));
  assert.deepEqual(await fs.readFile(locator), before);
});

test('the real download path hashes the archive once; an injected transport is still rechecked', async t => {
  const c = await area(t), value = fixture(platform), spec = releaseSpec(value.manifest, platform, platform === 'darwin' ? 'arm64' : 'x64');
  const runtime = path.join(c.directory, 'runtime'), cache = path.join(c.directory, 'cache');
  const original = https.get;
  t.after(() => { https.get = original; });
  let requests = 0;
  https.get = (url, settings, respond) => {
    requests++;
    const response = Readable.from([value.bytes]);
    Object.assign(response, { statusCode: 200, headers: { 'content-length': String(value.bytes.length) } });
    process.nextTick(() => respond(response));
    return new EventEmitter();
  };
  const archives = () => hashed.filter(file => path.basename(file) === spec.asset).length;
  const base = archives();
  const first = await ensureBinary(spec, { cache, runtime, environment: c.environment, publishImpl: publishFixture, downloadImpl: download });
  assert.equal(requests, 1);
  assert.equal(archives() - base, 1);
  for (let run = 0; run < 2; run++) {
    assert.deepEqual(await ensureBinary(spec, { cache, runtime, environment: c.environment, publishImpl: publishFixture,
      downloadImpl: () => assert.fail('warm entry downloaded') }), first);
  }
  assert.equal(archives() - base, 1);
  const injected = await area(t);
  await assert.rejects(ensureBinary(spec, { cache: path.join(injected.directory, 'cache'), runtime: path.join(injected.directory, 'runtime'),
    environment: injected.environment, publishImpl: publishFixture,
    downloadImpl: async (_, archive) => fs.writeFile(archive, Buffer.concat([value.bytes.subarray(1), Buffer.from('x')])),
    extractImpl: () => assert.fail('unverified archive extracted') }), /Pinned archive SHA-256 or size mismatch/);
  assert.equal(archives() - base, 2);
});

test('npm registration refresh still works through the selected image without moving its home', async t => {
  const c = await area(t, { STACKBITE_STATE_DIR: 'state' });
  const value = fixture(platform), counter = counters();
  const home = await installImage(value, path.join(c.directory, 'portable', 'stackbite'));
  const file = await writeLocator(c.root, home, c.environment.STACKBITE_STATE_DIR);
  const established = JSON.parse(await fs.readFile(file, 'utf8'));
  const prefix = path.join(c.directory, 'prefix');
  const packageRoot = path.join(prefix, platform === 'win32' ? 'node_modules/stackbite' : 'lib/node_modules/stackbite');
  await fs.mkdir(packageRoot, { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'stackbite' }));
  const tools = path.join(c.directory, 'tools');
  await fs.mkdir(tools);
  const nodeExecutable = path.join(tools, 'node'), npmCli = path.join(tools, 'npm-cli.js');
  await fs.writeFile(nodeExecutable, 'inert node identity');
  await fs.writeFile(npmCli, 'inert CLI identity');
  const registration = { root: packageRoot, prefix, node: await fs.realpath(nodeExecutable), cli: await fs.realpath(npmCli) };
  const maintenance = engine(counter, async (executable, argv, environment) => {
    assert.equal(executable, path.join(home, executableName));
    assert.deepEqual(argv, ['--record-install', path.join(c.app, targetName(value, platform))]);
    assert.equal(environment.STACKBITE_HOME, home);
    assert.deepEqual(JSON.parse(environment.STACKBITE_NPM_REGISTRATION), registration);
    await fs.writeFile(file, JSON.stringify({ ...established, npm_registration: registration }));
  });
  const settings = options(c, value, counter, { packageRoot, nodeExecutable, npmCli, spawnImpl: maintenance });
  await main(['room', 'list'], settings);
  assert.equal(counter.maintenance.length, 1);
  const bytes = await fs.readFile(file);
  await main(['room', 'list'], settings);
  assert.equal(counter.maintenance.length, 1);
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.equal(counter.downloads, 0);
  assert.equal(counter.launches.length, 2);
  assert.ok(counter.launches.every(launch => launch.executable === path.join(home, executableName)));
  await assert.rejects(fs.lstat(c.app), { code: 'ENOENT' });
});

test('a damaged pinned document of this release refuses before download or exec', async t => {
  const damages = {
    'manifest-truncated': async home => {
      const file = path.join(home, 'SHA256SUMS.json');
      await fs.writeFile(file, (await fs.readFile(file)).subarray(0, 20));
    },
    'manifest-digest': async home => {
      const file = path.join(home, 'SHA256SUMS.json'), hashes = JSON.parse(await fs.readFile(file, 'utf8'));
      await fs.writeFile(file, JSON.stringify({ ...hashes, 'portable.json': 'f'.repeat(64) }));
    },
    metadata: async home => {
      const file = path.join(home, 'portable.json');
      await fs.writeFile(file, JSON.stringify(JSON.parse(await fs.readFile(file, 'utf8')), null, 1));
    },
  };
  for (const [kind, damage] of Object.entries(damages)) {
    for (const binding of ['locator', 'explicit']) {
      const c = await area(t), value = fixture(platform), counter = counters();
      const home = await installImage(value, path.join(c.directory, 'portable'));
      await damage(home);
      await writeLocator(c.root, binding === 'locator' ? home : path.join(c.directory, 'gone'), path.join(c.directory, 'state'));
      const environment = binding === 'explicit' ? { ...c.environment, STACKBITE_HOME: home } : c.environment;
      await assert.rejects(main(['room', 'list'], options(c, value, counter, { environment })),
        /Pinned release manifest or metadata SHA-256 mismatch/, `${kind} ${binding}`);
      assert.equal(counter.downloads + counter.launches.length + counter.maintenance.length, 0);
      await assert.rejects(fs.lstat(c.app), { code: 'ENOENT' });
    }
  }
});

const FORMER = path.join('hostA-cache', 'stackbite', 'v1-' + 'd'.repeat(64));
const MATRIX = [['win32', 'x64', {}], ['linux', 'x64', { glibcVersionRuntime: '2.28' }], ['darwin', 'arm64', {}]];
function targetName(value, target) {
  return target === 'win32' ? `${value.manifest.version}-${value.manifest.commit.slice(0, 12)}` : value.root;
}
async function snapshot(directory) {
  const files = {};
  for (const name of await fs.readdir(directory, { recursive: true })) {
    const file = path.join(directory, name);
    if ((await fs.lstat(file)).isFile()) files[name] = (await fs.readFile(file)).toString('base64');
  }
  return files;
}

for (const [target, arch, runtime] of MATRIX) {
  for (const published of [false, true]) {
    test(`${target}-${arch} former-host cache selection is adopted once, never run in place (target ${published ? 'present' : 'missing'})`, async t => {
      const c = await area(t), value = fixture(target, {}, {}, arch), counter = counters();
      const root = target === 'win32' ? path.join(c.environment.LOCALAPPDATA, 'Stackbite') : path.join(c.environment.XDG_DATA_HOME, 'stackbite');
      const app = path.join(root, 'app'), durable = path.join(app, targetName(value, target));
      const former = await installImage(value, path.join(c.directory, FORMER));
      const locator = await writeLocator(root, former, path.join(c.directory, 'state'));
      if (published) await installImage(value, durable);
      const spawnImpl = (executable, argv, config) => {
        if (argv[0] !== '--record-install') return engine(counter)(executable, argv, config);
        counter.maintenance.push({ executable, argv });
        const child = new EventEmitter();
        (async () => {
          if (!await fs.lstat(argv[1]).catch(() => null)) await fs.cp(argv[3], argv[1], { recursive: true });
          const saved = JSON.parse(await fs.readFile(locator, 'utf8'));
          await fs.writeFile(locator, JSON.stringify({ ...saved, home: argv[1] }));
        })().then(() => child.emit('exit', 0, null), error => child.emit('error', error));
        return child;
      };
      const settings = options(c, value, counter, { platform: target, arch, ...runtime, spawnImpl });
      const before = await snapshot(former);
      await main(['room', 'list'], settings);
      assert.equal(counter.downloads, 0);
      assert.deepEqual(counter.maintenance.map(item => item.argv), [['--record-install', durable, '-', published ? durable : former, 'cache']]);
      assert.deepEqual(await snapshot(former), before);
      await main(['room', 'list'], settings);
      await fs.rm(path.join(c.directory, 'hostA-cache'), { recursive: true });
      await main(['room', 'list'], settings);
      assert.equal(counter.downloads, 0);
      assert.equal(counter.maintenance.length, 1);
      const image = path.join(durable, target === 'win32' ? 'stackbite.exe' : 'stackbite');
      assert.deepEqual(counter.launches.map(launch => [launch.executable, launch.config.env.STACKBITE_HOME]), Array(3).fill([image, durable]));
      assert.deepEqual(await fs.readdir(app), [path.basename(durable)]);
    });
  }
}

const installer = { [platform === 'win32' ? 'install.ps1' : 'install.sh']: Buffer.from('# inert installer') };

for (const published of [false, true]) {
  test(`a per-run canonical state override never runs a former-host cache in place (target ${published ? 'present' : 'missing'})`, async t => {
    const c = await area(t, { STACKBITE_STATE_DIR: 'state' }), value = fixture(platform, {}, installer), counter = counters();
    const durable = path.join(c.app, targetName(value, platform)), image = path.join(durable, executableName);
    const former = await installImage(value, path.join(c.directory, FORMER));
    const file = await writeLocator(c.root, former, c.environment.STACKBITE_STATE_DIR, { unknown_field: { kept: true } });
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    if (published) await installImage(value, durable);
    const run = path.join(c.directory, 'run-state'), override = { ...c.environment, STACKBITE_STATE_DIR: run };
    const before = await snapshot(former), locatorBytes = await fs.readFile(file);
    const overridden = options(c, value, counter, { environment: override,
      spawnImpl: engine(counter, async (_, [, target, , payload]) => publishFixture(payload, target, null, { existing: false })) });
    for (let run = 0; run < 3; run++) await main(['room', 'list'], overridden);
    assert.equal(counter.downloads, 0);
    assert.deepEqual(counter.maintenance.map(item => item.argv), published ? [] : [['--record-install', durable, '-', former, 'cache']]);
    assert.deepEqual(await fs.readFile(file), locatorBytes);
    assert.ok(counter.launches.every(launch => launch.config.env.STACKBITE_STATE_DIR === override.STACKBITE_STATE_DIR));
    assert.deepEqual(await snapshot(former), before);
    assert.deepEqual(await fs.readdir(c.app), [path.basename(durable)]);
    assert.deepEqual(counter.launches.map(launch => [launch.executable, launch.config.env.STACKBITE_HOME]), Array(3).fill([image, durable]));
    const normal = options(c, value, counter, { spawnImpl: engine(counter, async (_, [, target]) => {
      await fs.writeFile(file, JSON.stringify({ ...saved, home: target }));
    }) });
    await main(['room', 'list'], normal);
    const maintained = counter.maintenance.length;
    assert.deepEqual(counter.maintenance.at(-1).argv, ['--record-install', durable, '-', durable, 'cache']);
    const adopted = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(adopted, { ...saved, home: durable });
    const bytes = await fs.readFile(file);
    await main(['room', 'list'], normal);
    await main(['room', 'list'], overridden);
    assert.equal(counter.downloads, 0);
    assert.equal(counter.maintenance.length, maintained);
    assert.deepEqual(await fs.readFile(file), bytes);
    assert.deepEqual(await snapshot(former), before);
    assert.ok(counter.launches.every(launch => launch.executable === image));
  });
}

test('an empty canonical state moves the default selection once', async t => {
  const c = await area(t, { STACKBITE_STATE_DIR: 'state' }), value = fixture(platform, {}, installer), counter = counters();
  const durable = path.join(c.app, targetName(value, platform)), image = path.join(durable, executableName);
  const former = await installImage(value, path.join(c.directory, FORMER));
  const file = await writeLocator(c.root, former, c.environment.STACKBITE_STATE_DIR, { unknown_field: { kept: true } });
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  await installImage(value, durable);
  const settings = options(c, value, counter, { environment: { ...c.environment, STACKBITE_STATE_DIR: '' },
    spawnImpl: engine(counter, async (_, [, target]) => fs.writeFile(file, JSON.stringify({ ...saved, home: target }))) });
  for (let entry = 0; entry < 3; entry++) await main(['room', 'list'], settings);
  assert.equal(counter.downloads, 0);
  assert.deepEqual(counter.maintenance.map(item => item.argv), [['--record-install', durable, '-', durable, 'cache']]);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { ...saved, home: durable });
  assert.deepEqual(counter.launches.map(launch => [launch.executable, launch.config.env.STACKBITE_HOME]), Array(3).fill([image, durable]));
});

test('a missing or mismatched former cache image never fabricates a migration', async t => {
  for (const kind of ['missing', 'other-version', 'other-commit', 'null-platform']) {
    const c = await area(t, { STACKBITE_STATE_DIR: 'state' }), value = fixture(platform, {}, installer), counter = counters();
    const changes = { 'other-version': { version: '0.0.1' }, 'other-commit': { commit: 'b'.repeat(40) },
      'null-platform': { platform: null } }[kind] || {};
    const former = await installImage(fixture(platform, changes, installer), path.join(c.directory, FORMER));
    const file = await writeLocator(c.root, former, c.environment.STACKBITE_STATE_DIR, { unknown_field: { kept: true } });
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    if (kind === 'missing') await fs.rm(former, { recursive: true });
    const published = kind === 'null-platform';
    const durable = path.join(c.app, targetName(value, platform));
    if (published) await installImage(value, durable);
    const settings = options(c, value, counter, { spawnImpl: engine(counter, async (_, [, target, , payload]) => {
      await publishFixture(payload, target, null, { existing: false });
    }) });
    await main(['room', 'list'], settings);
    await main(['room', 'list'], settings);
    assert.equal(counter.downloads, published ? 0 : 1, kind);
    assert.equal(counter.maintenance.length, published ? 0 : 1, kind);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), saved, kind);
    assert.ok(counter.launches.every(launch => launch.executable === path.join(durable, executableName)), kind);
  }
});

async function staged(t, registration = {}) {
  const c = await area(t), value = fixture(platform), counter = counters();
  const old = path.join(c.app, 'old'), target = path.join(c.app, targetName(value, platform));
  await fs.mkdir(old, { recursive: true });
  await fs.writeFile(path.join(old, 'portable.json'), JSON.stringify({ version: '0.6.0' }));
  const locator = await writeLocator(c.root, old, path.join(c.directory, 'state'), registration), before = await fs.readFile(locator);
  const settings = options(c, value, counter, { spawnImpl: engine(counter, async (_, [, destination, , payload, word]) => {
    if (payload) await publishFixture(payload, destination, null, { existing: false });
    if (word === 'cache' || word === 'select') await writeLocator(c.root, destination, path.join(c.directory, 'state'), registration);
  }) });
  await main(['--status'], settings);
  assert.equal(counter.downloads, 1);
  assert.deepEqual(counter.maintenance.map(item => [item.argv[1], item.argv[4]]), [[target, 'stage']]);
  assert.deepEqual(await fs.readFile(locator), before);
  assert.equal(counter.launches[0].executable, path.join(target, executableName));
  counter.maintenance.length = 0;
  return { c, value, counter, settings, target, locator, before };
}
const sent = counter => counter.maintenance.splice(0).map(item => item.argv);

test('a version that --status only staged is installed by the next ordinary launch, whatever registration is recorded', async t => {
  for (const registration of [{}, { npm_registration: { root: '/another', prefix: '/', node: '/n', cli: '/c' } }]) {
    const { settings, counter, target } = await staged(t, registration);
    for (let run = 0; run < 2; run++) await main(['room', 'list'], settings);
    assert.deepEqual(sent(counter), [['--record-install', target, '-', target, 'cache']]);
    assert.equal(counter.downloads, 1);
  }
  const kept = await staged(t);
  await main(['room', 'list'], { ...kept.settings, environment: { ...kept.c.environment, STACKBITE_NPM_KEEP_LAUNCHERS: '1' } });
  assert.deepEqual(sent(kept.counter), []);
  assert.deepEqual(await fs.readFile(kept.locator), kept.before);
});

test('setup selects over whatever the locator names and records a first installation', async t => {
  const { c, value, settings, counter, target, locator } = await staged(t);
  for (let run = 0; run < 2; run++) await main(['setup'], settings);
  assert.deepEqual(sent(counter), Array(2).fill(['--record-install', target, '-', target, 'select']));
  await fs.unlink(locator);
  await main(['setup'], settings);
  assert.deepEqual(sent(counter), [['--record-install', target, '-', target, 'cache']]);
  await fs.unlink(locator);
  await main(['room', 'list'], settings);
  assert.deepEqual(sent(counter), [['--record-install', target, '-', target, 'cache']]);
  await fs.rm(target, { recursive: true });
  await main(['setup'], settings);
  const [[, destination, , , word]] = sent(counter);
  assert.deepEqual([destination, word, counter.downloads], [target, 'select', 2]);
  const custom = await installImage(value, path.join(c.directory, 'portable'));
  await fs.rm(target, { recursive: true });
  await writeLocator(c.root, custom, path.join(c.directory, 'state'));
  await main(['setup'], settings);
  assert.deepEqual(sent(counter), []);
});
