'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { main, releaseSpec } = require('./fixtures').bootstrap;
const { fixture, publishFixture, owned: makeOwned } = require('./fixtures');

const owned = t => makeOwned(t, 'sb65-');

function launcher(c) {
  const stdout = [], counter = { downloads: 0 };
  return { manifest: c.value.manifest, platform: process.platform, arch: process.arch,
    environment: c.environment, progress: () => {}, counter, stdout: { write: text => stdout.push(text) }, printed: stdout,
    stderr: { write: () => {} },
    downloadImpl: async (_, destination) => { counter.downloads++; await fs.writeFile(destination, c.value.bytes); },
    publishImpl: publishFixture };
}

async function selectedHome(c) {
  const names = await fs.readdir(c.app);
  assert.equal(names.length, 1);
  return path.join(c.app, names[0]);
}

for (const argv of [['--version'], ['--help']]) {
  test(`cold ${argv[0]} answers from the pinned release without download, publication or spawn`, async t => {
    const c = await owned(t);
    const options = launcher(c);
    options.downloadImpl = () => assert.fail('cold help/version must not download');
    options.spawnImpl = () => assert.fail('cold help/version must not start a runtime');
    assert.deepEqual(await main(argv, options), { code: 0, signal: null });
    const text = options.printed.join('');
    if (argv[0] === '--version') assert.equal(text, `Stackbite ${c.value.manifest.version} (${c.value.manifest.commit})\n`);
    else assert.match(text, /stackbite setup/);
    await assert.rejects(fs.lstat(c.app), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(c.cache), { code: 'ENOENT' });
  });
}

test('restart reports quota at the durable runtime root without a traceback or ephemeral launch', async t => {
  const c = await owned(t), calls = [], stages = [];
  const sibling = path.join(c.app, '0.0.1-bbbbbbbbbbbb');
  await fs.mkdir(sibling, { recursive: true });
  await fs.writeFile(path.join(sibling, 'keep'), 'existing runtime');
  const options = launcher(c);
  const download = options.downloadImpl;
  options.downloadImpl = (spec, destination) => {
    stages.push(path.dirname(destination));
    return download(spec, destination);
  };
  delete options.publishImpl;
  options.spawnImpl = (_, args) => {
    const child = new EventEmitter();
    calls.push(args);
    process.nextTick(() => child.emit('exit', 1, null));
    return child;
  };
  await assert.rejects(main(['restart'], options), /Runtime publication was refused/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '--record-install');
  assert.equal(path.dirname(calls[0][1]), c.app);
  assert.equal(calls[0].at(-1), 'cache');
  assert.equal(await fs.readFile(path.join(sibling, 'keep'), 'utf8'), 'existing runtime');
  assert.deepEqual(await fs.readdir(c.app), [path.basename(sibling)]);
  await assert.rejects(fs.lstat(path.join(c.root, 'default-install.json')), { code: 'ENOENT' });
  assert.equal(stages.length, 1);
  await assert.rejects(fs.lstat(stages[0]), { code: 'ENOENT' });
});

test('a failed publication retries; the durable runtime survives clearing the disposable cache', async t => {
  const c = await owned(t);
  const options = launcher(c);
  await assert.rejects(main(['setup'], { ...options, publishImpl() { throw Error('Runtime publication was refused'); } }),
    /Runtime publication was refused/);
  assert.deepEqual(await main(['setup'], options), { code: 0, signal: null });
  assert.equal(options.counter.downloads, 2);
  const home = await selectedHome(c);
  const image = path.join(home, c.value.image);
  const bytes = await fs.readFile(image);
  await fs.rm(c.cache, { recursive: true, force: true });
  await fs.rm(c.environment.XDG_CACHE_HOME, { recursive: true, force: true });
  assert.deepEqual(await main(['setup'], options), { code: 0, signal: null });
  assert.equal(options.counter.downloads, 2);
  assert.equal(await selectedHome(c), home);
  assert.deepEqual(await fs.readFile(image), bytes);
});

test('a selection in the previous cache layout is copied to the durable root with its state and identity', async t => {
  const c = await owned(t), options = launcher(c);
  assert.deepEqual(await main(['setup'], options), { code: 0, signal: null });
  const image = await selectedHome(c);
  const locator = path.join(c.root, 'default-install.json');
  const before = { home: image, state: c.environment.STACKBITE_STATE_DIR, installation_id: 'c'.repeat(32) };
  // Recreate the previous layout: the cache image is the selected home.
  const spec = releaseSpec(c.value.manifest, process.platform, process.arch);
  const legacy = path.join(c.cache, 'v1-' + createHash('sha256').update(JSON.stringify([spec.version, spec.commit, spec.key, spec.sha256])).digest('hex'));
  await fs.mkdir(c.cache, { recursive: true });
  await fs.cp(image, legacy, { recursive: true });
  await fs.writeFile(locator, JSON.stringify({ ...before, home: legacy }));
  await fs.rm(image, { recursive: true });
  options.downloadImpl = () => assert.fail('a verified previous-layout image must not download');
  const calls = [];
  options.publishImpl = async (source, target, pin, context) => {
    calls.push({ source, target, existing: context.existing });
    await publishFixture(source, target, pin, context);
  };
  assert.deepEqual(await main(['setup'], options), { code: 0, signal: null });
  assert.deepEqual(calls, [{ source: legacy, target: image, existing: false }]);
  assert.deepEqual(await fs.readFile(path.join(image, c.value.image)), await fs.readFile(path.join(legacy, c.value.image)));
  assert.deepEqual(await main(['setup'], options), { code: 0, signal: null });
  assert.deepEqual(calls.at(-1), { source: image, target: image, existing: true });
});

test('a different archive of the same release publishes a pin-qualified sibling and leaves the image intact', async t => {
  const c = await owned(t), options = launcher(c);
  assert.deepEqual(await main(['setup'], options), { code: 0, signal: null });
  const home = await selectedHome(c);
  const locator = path.join(c.root, 'default-install.json');
  const before = JSON.stringify({ home, state: c.environment.STACKBITE_STATE_DIR, installation_id: 'c'.repeat(32) });
  await fs.writeFile(locator, before);
  const next = fixture(process.platform, {}, { [process.platform === 'win32' ? 'install.ps1' : 'install.sh']: Buffer.from('# inert installer'),
    'runtime/next.txt': Buffer.from('a re-signed archive of the same build') }, process.arch);
  const spec = releaseSpec(next.manifest, process.platform, process.arch);
  options.manifest = next.manifest;
  options.downloadImpl = async (_, destination) => fs.writeFile(destination, next.bytes);
  assert.deepEqual(await main(['setup'], options), { code: 0, signal: null });
  const sibling = path.basename(home).replace(spec.version, `${spec.version}-pin${spec.sha256.slice(0, 10)}`);
  assert.deepEqual((await fs.readdir(c.app)).filter(name => !name.startsWith('.')).sort(), [path.basename(home), sibling].sort());
  await fs.access(path.join(c.app, sibling, 'runtime', 'next.txt'));
  await assert.rejects(fs.access(path.join(home, 'runtime', 'next.txt')), { code: 'ENOENT' });
  // The established selection is unchanged; the pinned launcher runs its own image.
  assert.equal(await fs.readFile(locator, 'utf8'), before);
});
