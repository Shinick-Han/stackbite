'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { gzipSync } = require('node:zlib');
const { releaseSpec, ensureBinary: prepareBinary, validatePayload, launchNative, main: launch } = require('./fixtures').bootstrap;
const { extractArchive, validateEntries, tarEntries, nativeTar } = require('../lib/archive');
const { cacheDirectory } = require('../lib/cache');
const VERSION = require('../../../package.json').version;
const { fixture, digest, tar, zip, publishFixture, zipExtract } = require('./fixtures');
const ensureBinary = (spec, options) => prepareBinary(spec, { publishImpl: publishFixture, runtime: options.cache, ...options });
const main = (argv, options) => launch(argv, { publishImpl: publishFixture, runtime: options.cache, ...options });

async function owned(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-npm-owned-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
const writeFixture = value => async (spec, target) => fs.writeFile(target, value.bytes, { flag: 'wx' });
test('package contract has no install hook/runtime dependencies and ships only the bootstrapper', () => {
  const pkg = require('../../../package.json');
  assert.equal(pkg.name, 'stackbite'); assert.match(pkg.version, /^\d+\.\d+\.\d+$/); assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');
  assert.equal(pkg.engines.node, '>=20'); assert.equal(pkg.bin.stackbite, 'packaging/npm/bin/stackbite.js');
  assert.deepEqual(pkg.bin, { stackbite: 'packaging/npm/bin/stackbite.js', 'stackbite-room': 'packaging/npm/bin/stackbite-room.js' });
  assert.equal(pkg.dependencies, undefined); assert.equal(pkg.scripts.postinstall, undefined);
  assert.deepEqual(pkg.files, ['packaging/npm/bin/', 'packaging/npm/lib/', 'packaging/npm/release.json']);
});
test('shipped pin identity is valid; unsupported architectures and alternate URLs fail before download', () => {
  const manifest = require('../release.json'), shipped = require('../lib/bootstrap').releaseSpec;
  for (const platform of ['win32', 'linux']) assert.equal(shipped(manifest, platform, 'x64').version, VERSION);
  for (const [platform, arch] of [['darwin', 'ia32'], ['linux', 'ia32'], ['win32', 'ia32']]) {
    assert.throws(() => shipped(manifest, platform, arch), /supported platforms/);
  }
  for (const [platform, arch] of [['win32', 'arm64'], ['linux', 'arm64'], ['darwin', 'x64']]) {
    if (manifest.platforms[`${platform}-${arch}`]) assert.equal(shipped(manifest, platform, arch).version, VERSION);
    else assert.throws(() => shipped(manifest, platform, arch), /pinned release asset/);
  }
  const value = fixture();
  value.manifest.platforms['linux-x64'].url += '?alternate=true';
  assert.throws(() => releaseSpec(value.manifest, 'linux', 'x64'), /pinned release asset/);
});
test('every shipped platform pin carries a release signature of the shipped anchor; any change to what it covers is refused', () => {
  const shipped = require('../lib/bootstrap').releaseSpec, glibc = { glibcVersionRuntime: '2.28' };
  const pristine = () => structuredClone(require('../release.json'));
  const keys = ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64'];
  assert.deepEqual(Object.keys(pristine().platforms), keys);
  for (const key of keys) assert.equal(shipped(pristine(), ...key.split('-'), glibc).signature, pristine().platforms[key].signature);
  const flip = text => text.slice(0, -1) + (text.endsWith('0') ? '1' : '0');
  const changes = {
    'archive digest': m => { m.platforms['linux-x64'].sha256 = flip(m.platforms['linux-x64'].sha256); },
    'commit beyond the asset name': m => { m.commit = flip(m.commit); },
    'another platform': m => { m.platforms['linux-x64'].signature = m.platforms['linux-arm64'].signature; },
    'one signature bit': m => { const s = m.platforms['linux-x64'].signature; m.platforms['linux-x64'].signature = (s[0] === 'A' ? 'B' : 'A') + s.slice(1); },
    'non-canonical base64 trailing bits': m => { const s = m.platforms['linux-x64'].signature;
      m.platforms['linux-x64'].signature = s.slice(0, 85) + String.fromCharCode(s.charCodeAt(85) + 1) + '=='; },
    'unpadded base64': m => { m.platforms['linux-x64'].signature = m.platforms['linux-x64'].signature.slice(0, 86); },
    'missing signature': m => { delete m.platforms['linux-x64'].signature; },
    'non-string signature': m => { m.platforms['linux-x64'].signature = 7; }
  };
  for (const [name, change] of Object.entries(changes)) {
    const manifest = pristine(); change(manifest);
    assert.throws(() => shipped(manifest, 'linux', 'x64', glibc), /Release signature could not be verified; reinstall/, name);
  }
  const { updatePublicKey, signPinned } = require('./fixtures');
  for (const anchor of [updatePublicKey, 'A'.repeat(64), '', undefined]) {
    assert.throws(() => shipped(pristine(), 'linux', 'x64', { ...glibc, updatePublicKey: anchor }), /Release signature/);
  }
  const other = fixture();
  signPinned({ ...other.manifest, version: '0.0.1' });
  assert.throws(() => releaseSpec(other.manifest, 'linux', 'x64', glibc), /Release signature/);
  assert.equal(releaseSpec(signPinned(other.manifest), 'linux', 'x64', glibc).version, VERSION);
});
test('Alpine/musl Linux fails explicitly before cache creation or download', async t => {
  const area = await owned(t), value = fixture(), cache = path.join(area, 'cache');
  await assert.rejects(main(['--version'], { manifest: value.manifest, platform: 'linux', arch: 'x64',
    glibcVersionRuntime: undefined, cache, environment: {},
    downloadImpl: () => assert.fail('musl must not download any release') }), /Alpine\/musl Linux is unsupported/);
  await assert.rejects(fs.stat(cache), { code: 'ENOENT' });
  assert.equal(releaseSpec(value.manifest, 'linux', 'x64', { glibcVersionRuntime: '2.35' }).key, 'linux-x64');
});
test('Linux requires glibc 2.28 or newer before selecting a release', () => {
  const { manifest } = fixture();
  const select = glibcVersionRuntime => releaseSpec(manifest, 'linux', 'x64', { glibcVersionRuntime });
  for (const version of ['1.99', '2.17', '2.27']) {
    assert.throws(() => select(version), {
      message: `Stackbite requires Linux x64/ARM64 with glibc 2.28+ (found ${version}). No release was downloaded.`
    });
  }
  for (const version of ['2.28', '2.28.1', '2.35', '3.0']) assert.equal(select(version).key, 'linux-x64');
});
for (const platform of ['linux', 'win32']) test(`native tar installs and revalidates pinned ${platform} fixture without another download`, async t => {
  if (process.platform !== 'win32' && platform === 'win32') return t.skip('ZIP extraction requires Windows native bsdtar');
  const cache = await owned(t), value = fixture(platform), spec = releaseSpec(value.manifest, platform, 'x64');
  let calls = 0;
  const downloadImpl = async (...args) => { calls++; await writeFixture(value)(...args); };
  const first = await ensureBinary(spec, { cache, downloadImpl });
  const handle = await fs.open(first.executable, 'r');
  try {
    const second = await ensureBinary(spec, { cache, downloadImpl });
    assert.deepEqual(second, first); assert.equal(calls, 1);
    assert.deepEqual(await fs.readdir(cache), [path.basename(first.home)]);
  } finally { await handle.close(); }
  assert.equal(await validatePayload(first.home, spec), first.executable);
});
test('concurrent initial invocations publish one immutable cache and clean only their staging directories', async t => {
  const cache = await owned(t), value = fixture(), spec = releaseSpec(value.manifest, 'linux', 'x64');
  let downloads = 0;
  const downloadImpl = async (...args) => { downloads++; await new Promise(resolve => setTimeout(resolve, 20)); await writeFixture(value)(...args); };
  const results = await Promise.all([ensureBinary(spec, { cache, downloadImpl }), ensureBinary(spec, { cache, downloadImpl })]);
  assert.deepEqual(results[0], results[1]); assert.equal(downloads, 2);
  assert.deepEqual(await fs.readdir(cache), [path.basename(results[0].home)]);
});
test('altered image manifest cannot bless a changed binary, and an altered image is never replaced/deleted', async t => {
  const cache = await owned(t), value = fixture(), spec = releaseSpec(value.manifest, 'linux', 'x64');
  const alter = async home => {
    const changed = Buffer.from('\x7fELFattacker payload');
    await fs.writeFile(path.join(home, 'stackbite'), changed);
    const manifestPath = path.join(home, 'SHA256SUMS.json');
    const hashes = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    hashes.stackbite = digest(changed); await fs.writeFile(manifestPath, JSON.stringify(hashes));
    return changed;
  };
  const result = await ensureBinary(spec, { cache, downloadImpl: writeFixture(value) });
  const changed = await alter(result.home);
  const sibling = await ensureBinary(spec, { cache, downloadImpl: writeFixture(value) });
  assert.equal(path.basename(sibling.home), spec.root.replace(spec.version, `${spec.version}-pin${spec.sha256.slice(0, 10)}`));
  assert.deepEqual(await fs.readFile(result.executable), changed);
  await alter(sibling.home);
  await assert.rejects(ensureBinary(spec, { cache, downloadImpl: () => assert.fail('an altered pinned image must not be replaced') }), /manifest or metadata SHA-256/);
  assert.ok((await fs.stat(sibling.home)).isDirectory());
});
test('per-file hash and portable product/version/commit identities are enforced', async t => {
  const area = await owned(t);
  const value = fixture(), spec = releaseSpec(value.manifest, 'linux', 'x64');
  const result = await ensureBinary(spec, { cache: path.join(area, 'valid'), downloadImpl: writeFixture(value) });
  await fs.writeFile(path.join(result.home, 'runtime', 'owned.txt'), 'tampered');
  await assert.rejects(validatePayload(result.home, spec), /file SHA-256 mismatch/);
  for (const change of [{ product: 'Other' }, { version: '0.0.1' }, { commit: 'b'.repeat(40) }]) {
    const bad = fixture('linux', change), badSpec = releaseSpec(bad.manifest, 'linux', 'x64');
    const cache = path.join(area, digest(Buffer.from(JSON.stringify(change))));
    await assert.rejects(ensureBinary(badSpec, { cache, downloadImpl: writeFixture(bad) }), /identity mismatch/);
    await assert.rejects(fs.lstat(cache), { code: 'ENOENT' });
  }
});
test('archive SHA-256 is checked before any extractor and staging is removed after failure', async t => {
  const cache = await owned(t), value = fixture(), spec = releaseSpec(value.manifest, 'linux', 'x64');
  await assert.rejects(ensureBinary(spec, { cache, downloadImpl: async (_, target) => fs.writeFile(target, Buffer.alloc(value.bytes.length)),
    extractImpl: () => assert.fail('unverified archive must never be extracted') }), /archive SHA-256/);
  assert.deepEqual(await fs.readdir(cache), []);
});
test('unsafe real archive paths/types are rejected before spawning native tar', async t => {
  const area = await owned(t), value = fixture();
  const cases = [
    [{ name: value.root + '/../escape', data: 'bad' }],
    [{ name: value.root + '/link', type: '2', link: '../../escape' }],
    [{ name: value.root + '/link', type: '1', link: value.root + '/file' }],
    [{ name: value.root + '/special', type: '3' }]
  ];
  for (let index = 0; index < cases.length; index++) {
    const archive = path.join(area, `bad-${index}.tar.gz`);
    await fs.writeFile(archive, gzipSync(tar(cases[index])));
    await assert.rejects(extractArchive(archive, area, value.pinned, { spawnImpl: () => assert.fail('preflight failure must not invoke tar') }), /archive|TAR/i);
  }
  const win = fixture('win32');
  for (const records of [[{ name: win.root + '/file', mode: 0o120777, data: '/outside' }],
    [{ name: win.root + '/A', data: 'one' }, { name: win.root + '/a', data: 'two' }]]) {
    const archive = path.join(area, 'bad.zip'); await fs.writeFile(archive, zip(records));
    await assert.rejects(extractArchive(archive, area, win.pinned, { spawnImpl: () => assert.fail('preflight failure must not invoke tar') }), /ZIP|Duplicate/);
  }
});
test('member validation refuses directory links, dangling/cyclic links and linked parents', () => {
  const root = fixture().root;
  for (const entries of [
    [{ name: root + '/link', kind: 'link', link: 'missing', size: 0 }],
    [{ name: root + '/dir', kind: 'directory', size: 0 }, { name: root + '/link', kind: 'link', link: 'dir', size: 0 }],
    [{ name: root + '/link', kind: 'link', link: 'file', size: 0 }, { name: root + '/link/child', kind: 'file', size: 1 }, { name: root + '/file', kind: 'file', size: 1 }],
    [{ name: root + '/a', kind: 'link', link: 'b', size: 0 }, { name: root + '/b', kind: 'link', link: 'a', size: 0 }]
  ]) assert.throws(() => validateEntries(entries, root, false), /Archive/);
  assert.doesNotThrow(() => validateEntries([{ name: root + '/runtime/lib', kind: 'file', size: 1 },
    { name: root + '/runtime/link', kind: 'link', link: 'lib', size: 0 }], root, false));
});
test('a ZIP member that expands past its declared size is cut at that size and refused by native tar', async t => {
  if (process.platform !== 'win32') return t.skip('ZIP extraction requires Windows native bsdtar');
  const area = await owned(t), value = fixture('win32'), archive = path.join(area, 'expansion.zip');
  await fs.writeFile(archive, zip([{ name: value.root + '/bomb', data: Buffer.alloc(16 * 1024 * 1024, 65), declaredSize: 1 }]));
  await assert.rejects(extractArchive(archive, area, value.pinned), /Native tar rejected the release archive/);
  assert.ok((await fs.stat(path.join(area, value.root, 'bomb'))).size <= 1);
});
test('a damaged ZIP member body is refused before publication without an inflation of its own', async t => {
  const area = await owned(t), value = fixture('win32', {}, { 'runtime/stored.bin': Buffer.from('stored fixture body') });
  const bytes = Buffer.from(value.bytes), at = bytes.indexOf(value.root + '/runtime/owned.txt') + (value.root + '/runtime/owned.txt').length;
  bytes[at + 5] ^= 0xff;
  const spec = { ...releaseSpec(value.manifest, 'win32', 'x64'), sha256: digest(bytes) };
  await assert.rejects(ensureBinary(spec, { cache: path.join(area, 'cache'), extractImpl: zipExtract(), downloadImpl: writeFixture({ bytes }) }),
    /Native tar rejected|SHA-256 mismatch/);
  await assert.rejects(fs.lstat(path.join(area, 'cache')), { code: 'ENOENT' });
});
test('tar is the first executable one on PATH on POSIX, then the usual places; Windows keeps its own bsdtar', async t => {
  const area = await owned(t), empty = path.join(area, 'empty'), plain = path.join(area, 'plain'), store = path.join(area, 'store');
  for (const directory of [empty, plain, store]) await fs.mkdir(directory);
  await fs.writeFile(path.join(plain, 'tar'), 'not executable', { mode: 0o644 });
  await fs.writeFile(path.join(store, 'tar'), '#!/bin/sh\n', { mode: 0o755 });
  const PATH = ['relative', empty, plain, store].join(path.delimiter);
  if (process.platform === 'win32') {
    assert.equal(nativeTar({ SystemRoot: 'C:\\Windows', PATH }), 'C:\\Windows\\System32\\tar.exe');
    return;
  }
  assert.equal(nativeTar({ PATH }), path.join(store, 'tar'));
  for (const environment of [{ PATH: empty }, {}]) assert.match(nativeTar(environment), /^(\/usr)?\/bin\/tar$/);
  // Without an absolute tar candidate, nativeTar refuses to fall back to relative PATH lookup.
  assert.equal(nativeTar({ PATH: ['.', 'relative', empty].join(path.delimiter) }, []), null);
  let spawned = false;
  const value = fixture('linux'), archive = path.join(area, 'rel.tgz');
  await fs.writeFile(archive, value.bytes);
  await assert.rejects(
    extractArchive(archive, path.join(area, 'out'), value.manifest.platforms['linux-x64'], { tarImpl: () => null, spawnImpl: () => { spawned = true; } }),
    /Native tar is unavailable/,
  );
  assert.equal(spawned, false);
});
test('TAR PAX metadata and selected cache ancestor aliases', async t => {
  const area = await owned(t), value = fixture(), archive = path.join(area, 'pax.tar');
  function pax(key, value) {
    const body = ` ${key}=${value}\n`;
    let length = body.length + 1;
    while (String(length).length + body.length !== length) length = String(length).length + body.length;
    return String(length) + body;
  }
  const name = value.root + '/runtime/long-owned-file';
  await fs.writeFile(archive, tar([{ name: '././@PaxHeader', type: 'x', data: pax('path', name) + pax('mtime', '123.25') },
    { name: 'header-name', data: 'owned fixture' }]));
  assert.deepEqual((await tarEntries(archive)).map(entry => entry.name), [name]);
  const outside = path.join(area, 'outside'), link = path.join(area, 'cache-link');
  await fs.mkdir(outside);
  try { await fs.symlink(outside, link, 'dir'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('Host cannot create disposable directory symlinks'); throw error; }
  const { resolveCacheDirectory, existingCacheDirectory } = require('../lib/cache');
  assert.equal(await resolveCacheDirectory(path.join(link, 'cache with spaces')), path.join(await fs.realpath(outside), 'cache with spaces'));
  assert.equal(await existingCacheDirectory(await resolveCacheDirectory(path.join(link, 'missing'))), false);
  assert.deepEqual(await fs.readdir(outside), []);
});
test('binary cache is separate from application state on both platforms', async t => {
  const area = await owned(t), home = path.join(area, 'home'), local = path.join(area, 'local');
  const state = path.join(area, 'custom state');
  assert.equal(cacheDirectory({ LOCALAPPDATA: local, STACKBITE_STATE_DIR: state }, 'win32'), path.join(local, 'Stackbite', 'cache'));
  assert.equal(cacheDirectory({ HOME: home, XDG_CACHE_HOME: path.join(area, 'xdg'), STACKBITE_STATE_DIR: state }, 'linux'), path.join(area, 'xdg', 'stackbite'));
  assert.deepEqual(await fs.readdir(area), []);
});

test('native child receives literal argv/inherited stdio, custom state, actual home and exit status', async t => {
  const area = await owned(t), value = fixture(), spec = releaseSpec(value.manifest, 'linux', 'x64');
  const stub = path.join(area, 'owned-stub.js'), receipt = path.join(area, 'receipt.json');
  await fs.writeFile(stub, "require('node:fs').writeFileSync(process.env.OWNED_RECEIPT, JSON.stringify({argv:process.argv.slice(2),home:process.env.STACKBITE_HOME,state:process.env.STACKBITE_STATE_DIR}));process.exit(7);");
  const argv = ['argument with spaces', '"quoted"', '$() ; &', '--rooms'];
  let invocation;
  const result = await main(argv, { manifest: value.manifest, platform: 'linux', arch: 'x64', cache: path.join(area, 'cache'),
    downloadImpl: writeFixture(value), environment: { ...process.env, STACKBITE_STATE_DIR: path.join(area, 'owned state'), OWNED_RECEIPT: receipt },
    spawnImpl(executable, args, options) { invocation = { executable, args, options }; return spawn(process.execPath, [stub, ...args], options); } });
  assert.deepEqual(result, { code: 7, signal: null });
  assert.equal(invocation.options.stdio, 'inherit'); assert.equal(invocation.options.shell, false);
  const actual = JSON.parse(await fs.readFile(receipt, 'utf8'));
  assert.deepEqual(actual.argv, argv); assert.equal(actual.state, path.join(area, 'owned state'));
  assert.equal(actual.home, path.dirname(invocation.executable));
  assert.equal(path.basename(invocation.executable), 'stackbite');
  assert.equal(path.basename(actual.home), spec.root);
});
test('state discovery stays native when the caller provides no state override', async t => {
  const area = await owned(t), value = fixture();
  const stub = path.join(area, 'state-stub.js'), receipt = path.join(area, 'state-receipt.json');
  await fs.writeFile(stub, "require('node:fs').writeFileSync(process.env.OWNED_RECEIPT, JSON.stringify({hasState:Object.hasOwn(process.env,'STACKBITE_STATE_DIR')}));");
  const environment = { ...process.env, OWNED_RECEIPT: receipt };
  delete environment.STACKBITE_STATE_DIR;
  const result = await main(['--status'], { manifest: value.manifest, platform: 'linux', arch: 'x64',
    cache: path.join(area, 'cache'), downloadImpl: writeFixture(value), environment,
    spawnImpl(executable, args, options) { return spawn(process.execPath, [stub, ...args], options); } });
  assert.deepEqual(result, { code: 0, signal: null });
  assert.deepEqual(JSON.parse(await fs.readFile(receipt, 'utf8')), { hasState: false });
});

test('launcher leaves frontend selection to the native runtime and keeps a caller opt-in', async t => {
  const area = await owned(t), value = fixture();
  const stub = path.join(area, 'frontend-stub.js'), receipt = path.join(area, 'frontend-receipt.json');
  await fs.writeFile(stub, "require('node:fs').writeFileSync(process.env.OWNED_RECEIPT, JSON.stringify({has:Object.hasOwn(process.env,'STACKBITE_FRONTEND'),value:process.env.STACKBITE_FRONTEND??null,argv:process.argv.slice(2)}));");
  const launch = async (extra, argv) => {
    const environment = { ...process.env, OWNED_RECEIPT: receipt, ...extra };
    if (!Object.hasOwn(extra, 'STACKBITE_FRONTEND')) delete environment.STACKBITE_FRONTEND;
    const result = await main(argv, { manifest: value.manifest, platform: 'linux', arch: 'x64',
      cache: path.join(area, 'cache'), downloadImpl: writeFixture(value), environment,
      spawnImpl(executable, args, options) { return spawn(process.execPath, [stub, ...args], options); } });
    assert.deepEqual(result, { code: 0, signal: null });
    return JSON.parse(await fs.readFile(receipt, 'utf8'));
  };
  assert.deepEqual(await launch({}, []), { has: false, value: null, argv: [] });
  assert.deepEqual(await launch({ STACKBITE_FRONTEND: 'python' }, []), { has: true, value: 'python', argv: [] });
  assert.deepEqual(await launch({}, ['--frontend', 'python']), { has: false, value: null, argv: ['--frontend', 'python'] });
});

test('parent signals are forwarded and child signal termination/handlers are preserved', async () => {
  const source = new EventEmitter(), child = new EventEmitter(), forwarded = [];
  child.kill = signal => forwarded.push(signal);
  const pending = launchNative('/owned/stackbite', [], {}, { signalSource: source, spawnImpl: () => child });
  source.emit('SIGINT'); assert.deepEqual(forwarded, ['SIGINT']);
  child.emit('exit', null, 'SIGINT'); assert.deepEqual(await pending, { code: null, signal: 'SIGINT' });
  assert.equal(source.listenerCount('SIGINT'), 0); assert.equal(source.listenerCount('SIGTERM'), 0);
});

test('release identity separates durable images; reuse still requires the full pinned validation', async t => {
  const cache = await owned(t), value = fixture(), spec = releaseSpec(value.manifest, 'linux', 'x64');
  const original = await ensureBinary(spec, { cache, downloadImpl: writeFixture(value) });
  assert.equal(path.basename(original.home), spec.root);
  for (const change of [{commit: 'b'.repeat(40)}, {version: '0.0.1'}]) {
    let downloads = 0;
    await assert.rejects(ensureBinary({...spec,...change}, {cache, downloadImpl: async () => {
      downloads++; throw new Error('distinct identity reached download');
    }}), /distinct identity reached download/);
    assert.equal(downloads, 1);
  }
  const repacked = { ...spec, sha256: 'c'.repeat(64) };
  assert.deepEqual(await ensureBinary(repacked, { cache, downloadImpl: () => assert.fail('validated image was downloaded again') }), original);
  await assert.rejects(ensureBinary({ ...repacked, manifestSha256: 'd'.repeat(64) }, { cache,
    downloadImpl: async (_, target) => fs.writeFile(target, value.bytes) }), /SHA-256/);
  assert.deepEqual(await fs.readdir(cache), [spec.root]);
  assert.equal(await validatePayload(original.home, spec), original.executable);
});
test('concurrent cached validation still hashes every byte of every pinned member', async t => {
  const area = await owned(t), extra = {};
  for (let index = 0; index < 48; index++) extra[`bulk/f${String(index).padStart(2, '0')}.bin`] = Buffer.alloc(65536 + index, index);
  const value = fixture('linux', {}, extra), spec = releaseSpec(value.manifest, 'linux', 'x64');
  const result = await ensureBinary(spec, { cache: area, downloadImpl: writeFixture(value) });
  assert.equal(await validatePayload(result.home, spec), result.executable);
  for (const name of ['bulk/f00.bin', 'bulk/f47.bin']) {
    const file = path.join(result.home, ...name.split('/')), original = await fs.readFile(file);
    const changed = Buffer.from(original); changed[changed.length - 1] ^= 1;
    await fs.writeFile(file, changed);
    await assert.rejects(validatePayload(result.home, spec), { message: `Release file SHA-256 mismatch: ${name}` });
    await fs.writeFile(file, original);
  }
  assert.equal(await validatePayload(result.home, spec), result.executable);
});
test('a walk failure wins over pending member hashes and leaves no unhandled rejection', async t => {
  const area = await owned(t), value = fixture(), spec = releaseSpec(value.manifest, 'linux', 'x64');
  const result = await ensureBinary(spec, { cache: path.join(area, 'cache'), downloadImpl: writeFixture(value) });
  await fs.writeFile(path.join(result.home, 'runtime', 'owned.txt'), 'tampered');
  const outside = path.join(area, 'outside');
  await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'file'), 'outside');
  try { await fs.symlink(outside, path.join(result.home, 'zz-link'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('Host cannot create disposable directory links'); throw error; }
  const unhandled = [], record = reason => unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    await assert.rejects(validatePayload(result.home, spec), /escapes the cache root/);
    await new Promise(resolve => setImmediate(resolve));
  } finally { process.removeListener('unhandledRejection', record); }
  assert.deepEqual(unhandled, []);
});

test('macOS arm64 selects the pinned payload and validates Mach-O and portable identity', async t => {
  const area = await owned(t), value = fixture('darwin');
  const spec = releaseSpec(value.manifest, 'darwin', 'arm64');
  assert.equal(spec.host, 'macos-arm64');
  const installed = await ensureBinary(spec, { cache: path.join(area, 'cache'), downloadImpl: writeFixture(value) });
  assert.equal(await validatePayload(installed.home, spec), installed.executable);
  const badPlatform = fixture('darwin', { platform: 'linux-x86_64' });
  await assert.rejects(ensureBinary(releaseSpec(badPlatform.manifest, 'darwin', 'arm64'), { cache: path.join(area, 'bad-platform'), downloadImpl: writeFixture(badPlatform) }), /identity mismatch/);
  const badImage = fixture('darwin', {}, { stackbite: Buffer.from('cffaedfe070000010000000002000000', 'hex') });
  await assert.rejects(ensureBinary(releaseSpec(badImage.manifest, 'darwin', 'arm64'), { cache: path.join(area, 'bad-image'), downloadImpl: writeFixture(badImage) }), /executable identity/);
});

test('macOS setup caches the runtime and normal launch passes the verified executable to spawn', async t => {
  const area = await owned(t), value = fixture('darwin'), cache = path.join(area, 'cache');
  const options = { manifest: value.manifest, platform: 'darwin', arch: 'arm64', cache,
    downloadImpl: writeFixture(value), environment: {}, progress: () => {} };
  assert.deepEqual(await main(['setup'], { ...options, spawnImpl: () => assert.fail('setup must not launch') }), { code: 0, signal: null });
  let invoked;
  const result = await main(['--version'], { ...options, downloadImpl: () => assert.fail('warm launch must use cache'),
    spawnImpl(executable, args, config) {
      invoked = { executable, args, config };
      const child = new EventEmitter();
      process.nextTick(() => child.emit('exit', 0, null));
      return child;
    } });
  assert.deepEqual(result, { code: 0, signal: null });
  assert.equal(path.basename(invoked.executable), 'stackbite');
  assert.deepEqual(invoked.args, ['--version']);
  assert.equal(invoked.config.shell, false);
  assert.equal(invoked.config.env.STACKBITE_HOME, path.dirname(invoked.executable));
});

for (const arch of ['arm64', 'x64']) {
  test(`macOS ${arch} pins the matching archive and refuses the other CPU and platform`, async t => {
    const area = await owned(t), value = fixture('darwin', {}, {}, arch);
    const spec = releaseSpec(value.manifest, 'darwin', arch);
    assert.equal(spec.host, arch === 'x64' ? 'macos-x86_64' : 'macos-arm64');
    assert.equal(spec.key, `darwin-${arch}`);
    const installed = await ensureBinary(spec, { cache: path.join(area, 'cache'), downloadImpl: writeFixture(value) });
    assert.equal(await validatePayload(installed.home, spec), installed.executable);
    const other = fixture('darwin', {}, {}, arch === 'x64' ? 'arm64' : 'x64');
    const wrongImage = fixture('darwin', {}, { stackbite: other.files.stackbite }, arch);
    await assert.rejects(ensureBinary(releaseSpec(wrongImage.manifest, 'darwin', arch), {
      cache: path.join(area, 'wrong-image'), downloadImpl: writeFixture(wrongImage) }), /executable identity/);
    const wrongPlatform = fixture('darwin', { platform: arch === 'x64' ? 'macos-arm64' : 'macos-x86_64' }, {}, arch);
    await assert.rejects(ensureBinary(releaseSpec(wrongPlatform.manifest, 'darwin', arch), {
      cache: path.join(area, 'wrong-platform'), downloadImpl: writeFixture(wrongPlatform) }), /identity mismatch/);
    assert.throws(() => releaseSpec(other.manifest, 'darwin', arch), /pinned release asset/);
  });
}

for (const [platform, host, ext] of [['win32', 'windows-arm64', '.zip'], ['linux', 'linux-arm64', '.tar.gz']]) {
  test(`${platform} arm64 selects ${host} (${ext}) and refuses the x64 manifest or platform`, async t => {
    if (process.platform !== 'win32' && platform === 'win32') return t.skip('ZIP extraction requires Windows native bsdtar');
    const area = await owned(t), value = fixture(platform, {}, {}, 'arm64');
    const runtime = platform === 'linux' ? { glibcVersionRuntime: '2.35' } : {};
    const spec = releaseSpec(value.manifest, platform, 'arm64', runtime);
    assert.equal(spec.key, `${platform}-arm64`);
    assert.equal(spec.host, host);
    assert.ok(spec.asset.endsWith(ext));
    const installed = await ensureBinary(spec, { cache: path.join(area, 'cache'), downloadImpl: writeFixture(value) });
    assert.equal(await validatePayload(installed.home, spec), installed.executable);
    const other = fixture(platform, {}, {}, 'x64');
    assert.throws(() => releaseSpec(other.manifest, platform, 'arm64', runtime), /pinned release asset/);
    const wrongPlatform = fixture(platform, { platform: platform === 'win32' ? 'windows-x64' : 'linux-x86_64' }, {}, 'arm64');
    await assert.rejects(ensureBinary(releaseSpec(wrongPlatform.manifest, platform, 'arm64', runtime), {
      cache: path.join(area, 'wrong-platform'), downloadImpl: writeFixture(wrongPlatform) }), /identity mismatch/);
    if (platform === 'linux') {
      assert.throws(() => releaseSpec(value.manifest, 'linux', 'arm64', { glibcVersionRuntime: undefined }), /Alpine\/musl Linux is unsupported/);
    }
  });
}
