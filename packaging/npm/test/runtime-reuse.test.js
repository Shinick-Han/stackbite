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
  for (const [binding, argv, damaged] of [['locator', ['--status'], executableName], ['explicit', ['--status'], executableName],
    ['locator', ['setup'], 'runtime/owned.txt'], ['explicit', ['setup'], 'runtime/owned.txt']]) {
    const c = await area(t), value = fixture(platform), counter = counters();
    const home = await installImage(value, path.join(c.directory, 'portable'));
    await fs.appendFile(path.join(home, damaged), 'changed');
    await writeLocator(c.root, binding === 'locator' ? home : path.join(c.directory, 'gone'), path.join(c.directory, 'state'));
    const environment = binding === 'explicit' ? { ...c.environment, STACKBITE_HOME: home } : c.environment;
    await assert.rejects(main(argv, options(c, value, counter, { environment })), { message: `Release file SHA-256 mismatch: ${damaged}` });
    assert.equal(counter.downloads + counter.launches.length + counter.maintenance.length, 0);
    await assert.rejects(fs.lstat(c.app), { code: 'ENOENT' });
  }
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
    // Rust serde_json writes object keys in sorted order (cli, node, prefix, root).
    const sorted = { cli: registration.cli, node: registration.node, prefix: registration.prefix, root: registration.root };
    await fs.writeFile(file, JSON.stringify({ ...established, npm_registration: sorted }));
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

function targetName(value, target) {
  return target === 'win32' ? `${value.manifest.version}-${value.manifest.commit.slice(0, 12)}` : value.root;
}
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
