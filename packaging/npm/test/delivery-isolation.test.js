'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { main } = require('./fixtures').bootstrap;
const { fixture, tar, zip, digest, zipExtract, snapshot, signPinned } = require('./fixtures');

const INCARNATION = 'b'.repeat(32);
const arch = platform => platform === 'darwin' ? 'arm64' : 'x64';

function installRoot(environment, platform) {
  return platform === 'win32' ? path.join(environment.LOCALAPPDATA, 'Stackbite')
    : path.join(environment.XDG_DATA_HOME, 'stackbite');
}

async function deliveryFixture(t, platform, changes = {}) {
  const area = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-delivery-'));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const home = path.join(area, 'home');
  const environment = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(area, 'local'),
    XDG_DATA_HOME: path.join(area, 'data'), XDG_CACHE_HOME: path.join(area, 'cache-home') };
  const root = installRoot(environment, platform);
  await fs.mkdir(root, { recursive: true });
  const journal = path.join(root, '.stackbite-uninstall.json');
  const record = { schema: 'stackbite.uninstall.v1', request_id: 'delivery-request', phase: 'prepared',
    accepted: true, removal_requested: true, remaining: [], recovery_command: null,
    install_identity: { root, incarnation: INCARNATION }, ...changes };
  await fs.writeFile(journal, JSON.stringify(record));
  await fs.writeFile(path.join(root, 'default-install.json'),
    JSON.stringify({ installation_id: INCARNATION, home: path.join(area, 'old-payload'), state: path.join(area, 'state') }));
  const cache = path.join(area, 'cache');
  await fs.mkdir(path.join(cache, 'v1-' + 'c'.repeat(64)), { recursive: true });
  return { area, environment, root, journal, record, cache };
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

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`${platform}: explicit uninstall continues an accepted capsule-less removal with a private pinned runtime`, async t => {
    const base = await deliveryFixture(t, platform), sample = fixture(platform);
    const before = await snapshot(base.area);
    for (const argv of [['uninstall'], ['delete', '--keep-data', '--apply']]) {
      const seen = [];
      const run = options(platform, sample, base, {
        spawnImpl(executable, args, spawnOptions) {
          run.calls.push({ executable, args, environment: spawnOptions.env });
          seen.push(fs.readFile(executable));
          const child = new EventEmitter();
          setImmediate(() => child.emit('exit', 2, null));
          return child;
        } });
      assert.deepEqual(await main(argv, run.value), { code: 2, signal: null });
      assert.equal(run.stages.length, 1);
      assert.equal(run.calls.length, 1);
      const [call] = run.calls, stage = run.stages[0];
      assert.deepEqual(call.args, argv);
      assert.equal(path.dirname(stage), path.resolve(os.tmpdir()));
      assert.equal(call.environment.STACKBITE_HOME, path.join(stage, 'extract', sample.root));
      assert.equal(call.executable, path.join(call.environment.STACKBITE_HOME, sample.image));
      assert.deepEqual(await seen[0], sample.files[sample.image]);
      assert.equal(call.environment.STACKBITE_NPM_REGISTRATION, undefined);
      assert.equal(call.environment.STACKBITE_INSTALL_BASELINE, undefined);
      assert.equal(call.environment.LOCALAPPDATA, base.environment.LOCALAPPDATA);
      await assert.rejects(fs.lstat(stage), { code: 'ENOENT' });
    }
    assert.deepEqual(await snapshot(base.area), before);
  });

  test(`${platform}: ordinary launch and setup still refuse the accepted removal without downloading`, async t => {
    const base = await deliveryFixture(t, platform), sample = fixture(platform);
    const before = await snapshot(base.area);
    for (const argv of [[], ['setup']]) {
      const run = options(platform, sample, base, {
        downloadImpl: () => assert.fail('normal launch downloaded during removal'),
        spawnImpl: () => assert.fail('normal launch executed during removal') });
      await assert.rejects(main(argv, run.value), /removal is in progress/);
    }
    assert.deepEqual(await snapshot(base.area), before);
  });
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

for (const platform of ['win32', 'linux']) {
  const tampered = {
    'archive bytes': sample => ({ ...sample, bytes: Buffer.concat([sample.bytes.subarray(0, -1), Buffer.from([sample.bytes.at(-1) ^ 1])]) }),
    'pinned manifest': sample => ({ ...sample, manifest: { ...sample.manifest, platforms: { [`${platform}-x64`]: {
      ...sample.pinned, manifestSha256: 'd'.repeat(64) } } } }),
    'unlisted member': sample => rebuilt(platform, sample, records => records.push({ name: sample.root + '/runtime/unlisted.exe', data: 'MZ planted' })),
    'escaping path': sample => rebuilt(platform, sample, records => records.push({ name: sample.root + '/../planted', data: 'planted' })),
    'replaced engine': sample => rebuilt(platform, sample, records => {
      records.find(record => record.name.endsWith('/' + sample.image)).data = Buffer.from(platform === 'win32' ? 'MZplanted' : '\x7fELFplanted');
    })
  };
  for (const [name, change] of Object.entries(tampered)) {
    test(`${platform}: tampered ${name} never executes and leaves no stage`, async t => {
      const base = await deliveryFixture(t, platform), sample = change(fixture(platform));
      const before = await snapshot(base.area);
      const run = options(platform, sample, base, { spawnImpl: () => assert.fail('tampered runtime executed') });
      await assert.rejects(main(['uninstall'], run.value),
        /SHA-256|mismatch|Unsafe archive path|disagree|Pinned archive|Invalid pinned/);
      assert.equal(run.stages.length, 1);
      for (const stage of run.stages) await assert.rejects(fs.lstat(stage), { code: 'ENOENT' });
      assert.deepEqual(await snapshot(base.area), before);
    });
  }
}

test('a corrupt cached runtime of this release stays an error and is never replaced by a download', async t => {
  const platform = 'linux', base = await deliveryFixture(t, platform), sample = fixture(platform);
  const spec = require('./fixtures').bootstrap.releaseSpec(sample.manifest, platform, 'x64', { glibcVersionRuntime: '2.28' });
  const key = createHash('sha256').update(JSON.stringify([spec.version, spec.commit, spec.key, spec.sha256])).digest('hex');
  const target = path.join(base.cache, `v1-${key}`);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'SHA256SUMS.json'), '{"planted":"payload"}');
  await fs.writeFile(path.join(target, 'portable.json'), '{}');
  const run = options(platform, sample, base, {
    downloadImpl: () => assert.fail('corrupt cache downloaded a replacement'),
    spawnImpl: () => assert.fail('corrupt cache executed') });
  await assert.rejects(main(['uninstall'], run.value), /SHA-256 mismatch/);
});

const ineligible = {
  'reinstalled (another incarnation)': async base => fs.writeFile(path.join(base.root, 'default-install.json'),
    JSON.stringify({ installation_id: 'e'.repeat(32), home: path.join(base.area, 'new'), state: path.join(base.area, 'state') })),
  'capsule already recorded': async base => fs.writeFile(base.journal,
    JSON.stringify({ ...base.record, recovery_command: ['sh', base.journal.replace(/\.json$/, '.sh')] })),
  'not accepted': async base => fs.writeFile(base.journal, JSON.stringify({ ...base.record, accepted: false })),
  'past prepared': async base => fs.writeFile(base.journal, JSON.stringify({ ...base.record, phase: 'stopped' })),
  'another installation root': async base => fs.writeFile(base.journal,
    JSON.stringify({ ...base.record, install_identity: { root: path.join(base.area, 'elsewhere'), incarnation: INCARNATION } }))
};
for (const [name, change] of Object.entries(ineligible)) {
  test(`${name}: the old journal never obtains a runtime`, async t => {
    const platform = 'linux', base = await deliveryFixture(t, platform), sample = fixture(platform);
    await change(base);
    const before = await snapshot(base.area);
    const run = options(platform, sample, base, {
      downloadImpl: () => assert.fail('ineligible journal downloaded a runtime'),
      spawnImpl: () => assert.fail('ineligible journal executed') });
    await assert.rejects(main(['uninstall'], run.value), /not cached/);
    assert.deepEqual(await snapshot(base.area), before);
  });
}

test('preview and help stay read-only and obtain no runtime', async t => {
  const platform = 'win32', base = await deliveryFixture(t, platform), sample = fixture(platform);
  const before = await snapshot(base.area);
  for (const argv of [['uninstall', '--preview'], ['delete', '--preview'], ['uninstall', '--help']]) {
    const run = options(platform, sample, base, {
      downloadImpl: () => assert.fail('preview downloaded a runtime'),
      spawnImpl: () => assert.fail('preview executed') });
    await assert.rejects(main(argv, run.value), /not cached/);
  }
  assert.deepEqual(await snapshot(base.area), before);
});

test('a journal changed while staging is not continued by the staged runtime', async t => {
  const platform = 'win32', base = await deliveryFixture(t, platform), sample = fixture(platform);
  const run = options(platform, sample, base, {
    async downloadImpl(spec, archive) {
      run.stages.push(path.dirname(archive));
      await fs.writeFile(base.journal, JSON.stringify({ ...base.record, request_id: 'another-request' }));
      await fs.writeFile(archive, sample.bytes);
    },
    spawnImpl: () => assert.fail('changed journal executed') });
  await assert.rejects(main(['uninstall'], run.value), /changed while staging/);
  await assert.rejects(fs.lstat(run.stages[0]), { code: 'ENOENT' });
});

for (const platform of ['win32', 'linux']) {
  test(`${platform}: a helper handed the removal keeps its staged runtime; finished or foreign handoffs do not`, async t => {
    const base = await deliveryFixture(t, platform), sample = fixture(platform);
    const replacement = (changes, supersedes = {}, sha256 = digest(sample.files[sample.image])) => (record, executable) => ({ ...record,
      request_id: 'replacement', supersedes: { request_id: record.request_id, install_identity: record.install_identity, ...supersedes },
      parent_resume: { state: 'waiting', runtime: { path: executable, sha256 } }, ...changes });
    const cases = [
      { name: 'waiting helper', keep: true, write: (record, executable) => ({ ...record,
        parent_resume: { state: 'waiting', runtime: { path: executable, sha256: digest(sample.files[sample.image]) } } }) },
      { name: 'finalized', keep: false, write: null },
      { name: 'other request', keep: false, write: (record, executable) => ({ ...record, request_id: 'other',
        parent_resume: { state: 'waiting', runtime: { path: executable } } }) },
      { name: 'its own replacement', keep: true, write: replacement({}) },
      { name: 'its own replacement after the locator was deleted', keep: true,
        write: replacement({ install_identity: { root: base.root, incarnation: 'f'.repeat(32) } }) },
      { name: 'a replacement of another request', keep: false, write: replacement({}, { request_id: 'third' }) },
      { name: 'a replacement in another installation', keep: false,
        write: replacement({ install_identity: { root: path.join(base.area, 'elsewhere'), incarnation: INCARNATION } }) },
      { name: 'a replacement with another helper image', keep: false, write: replacement({}, {}, 'e'.repeat(64)) },
      { name: 'installed runtime', keep: false, write: record => ({ ...record,
        parent_resume: { state: 'waiting', runtime: { path: path.join(base.area, 'old-payload', sample.image) } } }) }
    ];
    for (const item of cases) {
      await fs.writeFile(base.journal, JSON.stringify(base.record));
      const run = options(platform, sample, base, {
        spawnImpl(executable, args, spawnOptions) {
          run.calls.push({ executable, args, environment: spawnOptions.env });
          const child = new EventEmitter();
          setImmediate(async () => {
            if (item.write) await fs.writeFile(base.journal, JSON.stringify(item.write(base.record, executable)));
            else await fs.unlink(base.journal);
            child.emit('exit', item.keep ? 2 : 0, null);
          });
          return child;
        } });
      const result = await main(['uninstall'], run.value);
      assert.deepEqual(result, { code: item.keep ? 2 : 0, signal: null }, item.name);
      const stage = run.stages[0];
      if (item.keep) {
        t.after(() => fs.rm(stage, { recursive: true, force: true }));
        assert.deepEqual(await fs.readFile(run.calls[0].executable), sample.files[sample.image], item.name);
      } else await assert.rejects(fs.lstat(stage), { code: 'ENOENT' }, item.name);
      if (!item.write) assert.equal(await fs.readdir(base.cache).then(names => names.length), 1);
    }
  });
}

test('a runtime that cannot start leaves no stage and reports the start failure', async t => {
  const platform = 'linux', base = await deliveryFixture(t, platform), sample = fixture(platform);
  const run = options(platform, sample, base, {
    spawnImpl() { const child = new EventEmitter(); setImmediate(() => child.emit('error', new Error('ENOEXEC'))); return child; } });
  await assert.rejects(main(['uninstall'], run.value), /Cannot start the verified native Stackbite executable/);
  await assert.rejects(fs.lstat(run.stages[0]), { code: 'ENOENT' });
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

// A journal as the engine leaves it: every pin has its identity, and the saved command can be started.
async function savedCommand(t, platform = 'linux') {
  const base = await deliveryFixture(t, platform), state = path.join(base.area, 'state');
  const pin = async (file, bytes) => {
    if (bytes !== undefined) await fs.writeFile(file, bytes);
    const info = await fs.lstat(file, { bigint: true });
    return { path: file, identity: { device: String(info.dev), inode: String(info.ino) },
      ...(info.isFile() ? { sha256: digest(await fs.readFile(file)) } : {}) };
  };
  const helper = base.journal.replace(/\.json$/, '.sh'), capsule = base.journal.replace(/\.json$/, '.cleanup');
  const record = { ...base.record, phase: 'deferred', state, remove_data: true, processes_settled: true,
    recovery_command: ['sh', helper], helper_files: [await pin(helper, '#!/bin/sh\n'), await pin(capsule, 'inert capsule')],
    files: [await pin(path.join(base.area, 'product-file'), 'product')], directories: [await pin(base.root)] };
  // The engine writes both numbers as JSON numbers, whatever their size.
  const save = value => fs.writeFile(base.journal, JSON.stringify(value).replace(/"(device|inode)":"(\d+)"/g, '"$1":$2'));
  await save(record);
  return { ...base, state, record, save, pin, helper, capsule };
}
const elsewhere = pin => ({ ...pin, identity: { ...pin.identity, device: String(BigInt(pin.identity.device) ^ 1n) } });
async function removal(base, { argv = ['uninstall'], platform = 'linux', overrides = {} } = {}) {
  const sample = fixture(platform), run = options(platform, sample, base, overrides);
  const result = await main(argv, run.value).catch(error => error);
  return { ...run, result };
}
function startedSavedCommand(base, run, name) {
  assert.equal(run.stages.length, 0, name);
  assert.deepEqual(run.calls.map(call => [call.executable, call.args]),
    [[base.capsule, ['--internal-uninstall-finalize', base.journal, 'delivery-request']]], name);
}
function reachedRuntime(base, run, argv, record, name) {
  assert.equal(run.stages.length, 1, name + ': ' + run.result?.message);
  assert.deepEqual(run.calls.map(call => call.args), [argv], name);
  assert.ok(run.calls[0].executable.startsWith(run.stages[0]), name);
  assert.deepEqual(JSON.parse(run.calls[0].environment.STACKBITE_UNINSTALL_EXPECTED), { request_id: 'delivery-request',
    incarnation: INCARNATION, state: record.state, remove_data: record.remove_data }, name);
}

test('a journal that only the new runtime can finish reaches it with the typed command; every other one keeps its own', async t => {
  const base = await savedCommand(t), { record } = base, [product] = record.files, [root] = record.directories;
  startedSavedCommand(base, await removal(base), 'unchanged');
  const node = await base.pin(path.join(base.area, 'node'), 'node'), gone = { ...elsewhere(product), path: path.join(base.area, 'gone') };
  const registration = { root: base.root, root_identity: root.identity, prefix: base.area,
    prefix_identity: (await base.pin(base.area)).identity, package: product, tools: { node, cli: node } };
  for (const [name, changes] of Object.entries({ 'npm pins in place': { npm_registration: registration },
    'a file that is gone': { files: [gone] }, 'an absent root': { npm_registration_absent: { root: gone.path, root_identity: null } } })) {
    await base.save({ ...record, ...changes });
    startedSavedCommand(base, await removal(base), name);
  }
  const moved = elsewhere(root).identity;
  const cases = { 'an integration': { remaining: [{ kind: 'integration', provider: 'cursor', reason: 'x' }] },
    'remounted before': { remounted: true }, files: { files: [elsewhere(product)] },
    helper_files: { helper_files: [record.helper_files[0], elsewhere(record.helper_files[1])] },
    source_cleanup_pins: { source_cleanup_pins: [elsewhere(product)] }, directories: { directories: [elsewhere(root)] },
    'no pinned capsule': { helper_files: record.helper_files.slice(0, 1) },
    'npm root': { npm_registration: { ...registration, root_identity: moved } },
    'npm prefix': { npm_registration_absent: { prefix: base.area, prefix_identity: moved } },
    'npm package': { npm_cleanup_debt: { ...registration, tools: undefined, package: elsewhere(product) } },
    'npm tool': { npm_registration: { ...registration, tools: { node, cli: elsewhere(node) } } },
    'npm command': { npm_registration: { ...registration, recovery_files: [elsewhere(product)] } },
    'npm retained path': { npm_cleanup_debt: { ...registration, retained_paths: [elsewhere(root)] } } };
  for (const [name, changes] of Object.entries(cases)) {
    await base.save({ ...record, ...changes });
    const before = await fs.readFile(base.journal);
    reachedRuntime(base, await removal(base), ['uninstall'], record, name);
    assert.deepEqual(await fs.readFile(base.journal), before, name);
  }
  for (const [saved, argv] of [[true, ['uninstall', '--keep-data']], [false, ['uninstall', '--yes']]]) {
    await base.save({ ...record, remove_data: saved });
    reachedRuntime(base, await removal(base, { argv }), argv, { ...record, remove_data: saved }, 'policy ' + saved);
  }
  await base.save({ ...record, remove_data: false });
  startedSavedCommand(base, await removal(base, { argv: ['uninstall', '--keep-data'] }), 'the same policy');
});

test('a pin that cannot be read goes to the new runtime, one that is gone does not, and devices are compared exactly', async t => {
  const base = await savedCommand(t), [product] = base.record.files, lstat = fs.lstat;
  let answer = null;
  t.mock.method(fs, 'lstat', async (file, ...rest) => {
    const info = await lstat(file, ...rest);
    if (file !== product.path || !answer) return info;
    if (typeof answer === 'string') throw Object.assign(new Error(answer), { code: answer });
    return Object.assign(info, { dev: answer });
  });
  for (const code of ['EACCES', 'EIO', 'ESTALE']) {
    answer = code;
    reachedRuntime(base, await removal(base), ['uninstall'], base.record, code);
  }
  answer = 'ENOENT';
  startedSavedCommand(base, await removal(base), 'ENOENT');
  answer = 2n ** 53n + 1n;
  await base.save({ ...base.record, files: [{ ...product, identity: { ...product.identity, device: String(answer) } }] });
  startedSavedCommand(base, await removal(base), 'above 2^53');
  await base.save({ ...base.record, files: [{ ...product, identity: { ...product.identity, device: String(answer - 1n) } }] });
  reachedRuntime(base, await removal(base), ['uninstall'], base.record, 'one below');
});

test('on Windows the short volume number of Node is the one the engine recorded; an old capsule goes to the new runtime', async t => {
  const { mayStartSavedCommand } = require('../lib/uninstall-registration');
  const base = await savedCommand(t), [product] = base.record.files;
  const allowed = record => mayStartSavedCommand(record, JSON.stringify(record), ['uninstall'], { STACKBITE_STATE_DIR: base.state }, 'win32');
  const volume = device => ({ ...base.record, files: [{ ...product, identity: { ...product.identity, device: String(device) } }] });
  const low = BigInt.asUintN(32, BigInt(product.identity.device));
  assert.equal(await allowed(volume((0x5a5an << 32n) | low)), true);
  assert.equal(await allowed(volume((0x5a5an << 32n) | (low ^ 1n))), false);
  assert.equal(await allowed({ ...base.record, native_capsule: { path: 'C:\\old' } }), false);
});

test('the saved command starts only for a state that is certain, and with the request that was checked', async t => {
  const base = await savedCommand(t), { record } = base, preferences = path.join(base.root, 'launch-preferences.json');
  const selected = value => ({ ...base, environment: { ...base.environment, STACKBITE_STATE_DIR: value } });
  startedSavedCommand(base, await removal(selected(base.state)), 'named state');
  for (const value of ['', path.join(base.area, 'other')]) {
    reachedRuntime(base, await removal(selected(value)), ['uninstall'], record, 'state ' + JSON.stringify(value));
  }
  await fs.writeFile(preferences, '{}');
  reachedRuntime(base, await removal(base), ['uninstall'], record, 'saved preferences');
  await fs.unlink(preferences);
  await fs.writeFile(path.join(base.root, 'default-install.json'), 'not json');
  assert.equal((await removal(base)).calls.length, 0, 'unreadable locator');
  await fs.unlink(path.join(base.root, 'default-install.json'));
  reachedRuntime(base, await removal(base), ['uninstall'], record, 'no locator, another state');
  await base.save({ ...record, state: path.join(base.environment.HOME, '.local', 'state', 'stackbite') });
  startedSavedCommand(base, await removal(base), 'no locator, the default state');

  const read = fs.readFile;
  t.mock.method(fs, 'readFile', async (file, ...rest) => {
    const bytes = await read(file, ...rest);
    if (file === base.capsule) {
      await fs.writeFile(base.helper, '#!/bin/sh\n# the script of another request\n');
      await base.save({ ...record, request_id: 'another-request', remove_data: false });
    }
    return bytes;
  });
  startedSavedCommand(base, await removal(base), 'replaced after the check');
});
