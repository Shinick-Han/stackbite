'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { main } = require('./fixtures').bootstrap;
const { fixture, tar, zip, digest, zipExtract, snapshot, signPinned } = require('./fixtures');

const arch = platform => platform === 'darwin' ? 'arm64' : 'x64';

function installRoot(environment, platform) {
  return platform === 'win32' ? path.join(environment.LOCALAPPDATA, 'Stackbite')
    : path.join(environment.XDG_DATA_HOME, 'stackbite');
}

/** An installation whose runtime is gone from the cache while its locator and state are still there. */
async function deliveryFixture(t, platform) {
  const area = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-delivery-'));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const home = path.join(area, 'home');
  const environment = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(area, 'local'),
    XDG_DATA_HOME: path.join(area, 'data'), XDG_CACHE_HOME: path.join(area, 'cache-home') };
  const root = installRoot(environment, platform);
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'default-install.json'),
    JSON.stringify({ installation_id: 'b'.repeat(32), home: path.join(area, 'old-payload'), state: path.join(area, 'state') }));
  const cache = path.join(area, 'cache');
  await fs.mkdir(cache, { recursive: true });
  return { area, environment, root, cache };
}

function options(platform, sample, base, overrides = {}) {
  const stages = [], calls = [];
  const value = { manifest: sample.manifest, platform, arch: arch(platform), glibcVersionRuntime: '2.28',
    environment: base.environment, cache: base.cache, progress: () => {},
    ...(platform === 'win32' ? { extractImpl: zipExtract() } : {}),
    async downloadImpl(spec, archive) { stages.push(path.dirname(archive)); await fs.writeFile(archive, sample.bytes); },
    spawnImpl(executable, args, spawnOptions) {
      calls.push({ executable, args, environment: spawnOptions.env });
      const child = new EventEmitter();
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    }, ...overrides };
  return { value, stages, calls };
}


function rebuilt(platform, sample, mutate) {
  const records = Object.entries(sample.files).map(([name, data]) => ({ name: sample.root + '/' + name, data,
    mode: name === sample.image ? 0o100755 : 0o100644 }));
  mutate(records);
  const bytes = platform === 'win32' ? zip(records) : require('node:zlib').gzipSync(tar(records));
  const key = `${platform}-${arch(platform)}`;
  const manifest = signPinned({ ...sample.manifest, platforms: { [key]: { ...sample.pinned, sha256: digest(bytes), size: bytes.length } } });
  return { ...sample, bytes, manifest };
}

test('a removal with no cached runtime obtains none and changes nothing; previews and help neither', async t => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const base = await deliveryFixture(t, platform), sample = fixture(platform);
    const before = await snapshot(base.area);
    for (const argv of [['uninstall'], ['delete', '--yes'], ['uninstall', '--keep-data'], ['uninstall', '--preview'],
      ['delete', '--preview'], ['uninstall', '--help']]) {
      const run = options(platform, sample, base, {
        downloadImpl: () => assert.fail('a removal downloaded a runtime'),
        spawnImpl: () => assert.fail('a removal executed') });
      await assert.rejects(main(argv, run.value), /not cached/, argv.join(' '));
    }
    assert.deepEqual(await snapshot(base.area), before);
  }
});

test('the ZIP stand-in extracts exactly the pinned members, as native tar does where it reads ZIP', async t => {
  const area = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-delivery-'));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const sample = fixture('win32'), archive = path.join(area, sample.pinned.asset);
  const spec = require('./fixtures').bootstrap.releaseSpec(sample.manifest, 'win32', 'x64');
  await fs.writeFile(archive, sample.bytes);
  const trees = {};
  for (const host of new Set(['linux', process.platform])) {
    const destination = path.join(area, host);
    await fs.mkdir(destination);
    await zipExtract(host)(archive, destination, spec);
    trees[host] = await snapshot(destination);
  }
  const files = Object.fromEntries(Object.entries(trees.linux).filter(([name]) => !name.endsWith('/')));
  assert.deepEqual(files, Object.fromEntries(Object.entries(sample.files)
    .map(([name, bytes]) => [sample.root + '/' + name, digest(bytes)]).sort(([a], [b]) => a < b ? -1 : 1)));
  for (const tree of Object.values(trees)) assert.deepEqual(tree, trees.linux);
  const escaping = rebuilt('win32', sample, records => records.push({ name: sample.root + '/../../planted', data: 'planted' }));
  const hostile = path.join(area, 'hostile'), target = path.join(hostile, 'inner');
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(archive, escaping.bytes);
  await assert.rejects(zipExtract('linux')(archive, target, { ...spec, sha256: escaping.manifest.platforms['win32-x64'].sha256 }),
    /Unsafe archive path/);
  const { zipTarStandIn } = require('./fixtures');
  assert.equal(await new Promise(resolve => zipTarStandIn('tar', ['-xf', archive, '-C', target]).once('close', resolve)), 1);
  assert.deepEqual(await fs.readdir(hostile), ['inner']);
});
