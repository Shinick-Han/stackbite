'use strict';
// UX-070 FS: a warm start takes the stored proof of an earlier full validation
// of the exact files it runs, and hashes every member again whenever the record,
// a file, the pins or the request say otherwise.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');

// Count hashes before bootstrap binds the helpers.
const common = require('../lib/common');
const hashed = [];
const originalHash = common.hashFile, originalHashSync = common.hashFileSync;
common.hashFile = (file, ...rest) => { hashed.push(path.resolve(file)); return originalHash(file, ...rest); };
common.hashFileSync = (file, ...rest) => { hashed.push(path.resolve(file)); return originalHashSync(file, ...rest); };
const { main } = require('./fixtures').bootstrap;
const { fixture, publishFixture } = require('./fixtures');

const platform = process.platform;

async function area(t, { store = true } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sbpp-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const environment = {};
  for (const [key, leaf] of Object.entries({ HOME: 'home', USERPROFILE: 'home', LOCALAPPDATA: 'local',
    XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'states', XDG_CACHE_HOME: 'cache' })) environment[key] = path.join(directory, leaf);
  const root = platform === 'win32' ? path.join(environment.LOCALAPPDATA, 'Stackbite') : path.join(environment.XDG_DATA_HOME, 'stackbite');
  const arch = platform === 'darwin' ? 'arm64' : 'x64';
  const value = fixture(platform, {}, {}, arch), counter = { downloads: 0, launches: [] };
  const options = (extra = {}) => ({ manifest: value.manifest, platform, arch, environment: { ...environment, ...extra },
    progress: () => {}, stdout: { write: () => {} }, stderr: { write: () => {} },
    downloadImpl: async (spec, archive) => { counter.downloads++; await fs.writeFile(archive, value.bytes, { flag: 'wx' }); },
    spawnImpl: (executable, argv) => {
      const child = new EventEmitter();
      counter.launches.push({ executable, argv });
      process.nextTick(() => child.emit('exit', 0, null));
      return child;
    } });
  // First publication: download, extraction and two full validations.
  assert.deepEqual(await main(['--status'], { ...options(), publishImpl: publishFixture }), { code: 0, signal: null });
  const [name] = await fs.readdir(path.join(root, 'app'));
  const home = await fs.realpath(path.join(root, 'app', name));
  // The verified native engine creates the update directory; the fixture stands in for it.
  const proofs = path.join(root, '.stackbite-update', 'package-proof');
  if (store) await fs.mkdir(proofs, { recursive: true, mode: 0o700 });
  const pinned = Object.keys(value.files).filter(file => !['SHA256SUMS.json', 'SHA256SUMS'].includes(file)).length;
  const run = async (argv = ['--status'], extra = {}) => {
    hashed.length = 0;
    const result = await main(argv, options(extra)).catch(error => ({ error: error.message }));
    return { result, hashed: hashed.length };
  };
  return { root, home, proofs, value, counter, pinned, run };
}
const ok = { code: 0, signal: null };
const records = async c => (await fs.readdir(c.proofs)).filter(name => name.endsWith('.npm.json'));

test('the second warm start records a full validation and later starts hash no member', async t => {
  const c = await area(t);
  assert.deepEqual(await records(c), []);
  assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
  assert.equal((await records(c)).length, 1);
  for (let start = 0; start < 3; start++) assert.deepEqual(await c.run(), { result: ok, hashed: 0 });
  assert.equal((await records(c)).length, 1);
  assert.equal((await fs.readdir(c.proofs)).length, 1, 'no temporary file is left');
  assert.equal(c.counter.downloads, 1);
});

test('a warm start records its proof without touching a temporary file left by the same PID', async t => {
  const c = await area(t);
  assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
  const [name] = await records(c), record = path.join(c.proofs, name);
  const foreign = `${record}.${process.pid}.tmp`;
  await fs.unlink(record);
  await fs.writeFile(foreign, 'foreign-marker');
  assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
  assert.equal(await fs.readFile(foreign, 'utf8'), 'foreign-marker');
  assert.deepEqual((await fs.readdir(c.proofs)).sort(), [name, path.basename(foreign)]);
  assert.deepEqual(await c.run(), { result: ok, hashed: 0 });
});

test('without the installation update directory nothing is recorded and every start hashes every member', async t => {
  const c = await area(t, { store: false });
  for (let start = 0; start < 3; start++) assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
  await assert.rejects(fs.lstat(c.proofs), { code: 'ENOENT' });
});

test('on demand, off, setup and removal checks hash every member', async t => {
  const c = await area(t);
  await c.run();
  assert.deepEqual(await c.run(), { result: ok, hashed: 0 });
  assert.deepEqual(await c.run(['--status'], { STACKBITE_PACKAGE_PROOF: 'verify' }), { result: ok, hashed: c.pinned });
  assert.deepEqual(await c.run(['--status'], { STACKBITE_PACKAGE_PROOF: 'off' }), { result: ok, hashed: c.pinned });
  assert.equal((await c.run(['setup'])).hashed, c.pinned);
  assert.equal((await c.run(['setup', '--check'])).hashed, c.pinned);
  assert.equal((await c.run(['uninstall'])).hashed, c.pinned);
  assert.deepEqual(await c.run(), { result: ok, hashed: 0 });
});

test('a rewritten, replaced, added or removed file is found by a full validation', async t => {
  const c = await area(t);
  await c.run();
  assert.deepEqual(await c.run(), { result: ok, hashed: 0 });
  const member = path.join(c.home, 'runtime', 'build-info.json'), bytes = await fs.readFile(member);

  // The same bytes written again: validated in full once, then recorded again.
  await new Promise(resolve => setTimeout(resolve, 20));
  await fs.writeFile(member, bytes);
  assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
  assert.deepEqual(await c.run(), { result: ok, hashed: 0 });

  // The same bytes in another file under the same name.
  await fs.writeFile(member + '.next', bytes);
  await fs.rm(member);
  await fs.rename(member + '.next', member);
  assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
  assert.deepEqual(await c.run(), { result: ok, hashed: 0 });

  // Same-size other bytes with the write time put back: refused, and never recorded.
  const before = await fs.stat(c.value.image ? path.join(c.home, c.value.image) : member);
  const target = c.value.image ? path.join(c.home, c.value.image) : member;
  const original = await fs.readFile(target), changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  await fs.writeFile(target, changed);
  await fs.utimes(target, before.atime, before.mtime);
  for (let start = 0; start < 2; start++) {
    const refused = await c.run();
    assert.notDeepEqual(refused.result, ok);
    assert.ok(refused.hashed > 0);
  }
  await fs.writeFile(target, original);
  assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
  assert.deepEqual(await c.run(), { result: ok, hashed: 0 });

  // An undeclared file is refused by the walk itself, with or without a record.
  await fs.writeFile(path.join(c.home, 'extra.bin'), 'x');
  assert.notDeepEqual((await c.run()).result, ok);
  await fs.rm(path.join(c.home, 'extra.bin'));
  assert.deepEqual((await c.run()).result, ok);
});

test('a record that says anything else, or is not a regular file, proves nothing', async t => {
  const c = await area(t);
  await c.run();
  const [name] = await records(c), record = path.join(c.proofs, name);
  const document = JSON.parse(await fs.readFile(record, 'utf8'));
  assert.deepEqual(Object.keys(document).sort(), ['claim', 'schema']);
  for (const other of [{ ...document, claim: 'a'.repeat(64) }, { ...document, schema: 'other' }, { ...document, extra: 1 }, 'not json']) {
    await fs.writeFile(record, typeof other === 'string' ? other : JSON.stringify(other));
    assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
    assert.deepEqual(await c.run(), { result: ok, hashed: 0 }, 'the full validation records itself again');
  }
  await fs.rm(record);
  await fs.mkdir(record);
  for (let start = 0; start < 2; start++) assert.deepEqual(await c.run(), { result: ok, hashed: c.pinned });
});
