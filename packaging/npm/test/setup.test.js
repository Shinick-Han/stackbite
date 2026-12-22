'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { spawnSync } = require('node:child_process');
const { main, ensureBinary, releaseSpec } = require('./fixtures').bootstrap;
const { parseSetup } = require('../lib/setup');
const { cacheDirectory } = require('../lib/cache');
const { fixture, publishFixture } = require('./fixtures');
const { download } = require('../lib/download');

async function owned(t) {
  const area = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-setup-owned-'));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  return area;
}
function options(area, value = fixture()) {
  const output = [];
  return { manifest: value.manifest, platform: 'linux', arch: 'x64', glibcVersionRuntime: '2.35', publishImpl: publishFixture,
    cache: path.join(area, 'cache'), runtime: path.join(area, 'runtime'), environment: { STACKBITE_STATE_DIR: path.join(area, 'state'), TOKEN: 'secret-fixture' },
    stderr: { write: text => output.push(text) }, output,
    downloadImpl: (_, destination) => fs.writeFile(destination, value.bytes, { flag: 'wx' }),
    spawnImpl: () => assert.fail('setup must not start an app/backend') };
}
async function withoutWrites(action) {
  const methods = ['mkdir', 'mkdtemp', 'writeFile', 'rename', 'rm', 'chmod', 'unlink', 'copyFile'];
  const originals = new Map(methods.map(name => [name, fs[name]]));
  try {
    for (const name of methods) fs[name] = () => assert.fail(`check must not call fs.${name}`);
    return await action();
  } finally { for (const [name, original] of originals) fs[name] = original; }
}

test('only the leading setup command and its single --check flag are consumed', () => {
  assert.deepEqual(parseSetup(['setup']), { checkOnly: false });
  assert.deepEqual(parseSetup(['setup', '--check']), { checkOnly: true });
  for (const argv of [[], ['--check'], ['room', 'setup'], ['--', 'setup'], ['setup-room']]) assert.equal(parseSetup(argv), null);
  for (const argv of [['setup', '--other'], ['setup', '--check', '--check'], ['setup', '--check=true'], ['setup', 'room']]) {
    assert.throws(() => parseSetup(argv), /Usage: stackbite setup/);
  }
});

test('cold setup prepares the pinned runtime, reports safe stages, and never starts a backend', async t => {
  const area = await owned(t), value = fixture(), config = options(area, value);
  assert.deepEqual(await main(['setup'], config), { code: 0, signal: null });
  assert.deepEqual(config.output, [
    'Stackbite: Downloading pinned runtime...\n', 'Stackbite: Verifying archive...\n',
    'Stackbite: Extracting runtime...\n', 'Stackbite: Validating runtime files...\n',
    'Stackbite: Publishing runtime...\n', 'Stackbite: Validating published runtime...\n',
    'Stackbite: Pinned runtime is ready.\n'
  ]);
  assert.doesNotMatch(config.output.join(''), /https?:|secret-fixture|TOKEN|STATE_DIR/);
  assert.deepEqual(await fs.readdir(area), ['runtime']);
  assert.equal((await fs.readdir(config.runtime)).length, 1);
});

test('setup with a fake streamed HTTPS/CDN download never prints credential URLs', async t => {
  const area = await owned(t), value = fixture(), config = options(area, value);
  let requests = 0;
  const request = (url, settings, callback) => {
    const req = new EventEmitter();
    const response = Readable.from(requests++ === 0 ? [] : [value.bytes.subarray(0, 17), value.bytes.subarray(17)]);
    response.statusCode = requests === 1 ? 302 : 200;
    response.headers = requests === 1 ? { location: 'https://release-assets.githubusercontent.com/fixture?signature=secret-fixture' }
      : { 'content-length': String(value.bytes.length) };
    queueMicrotask(() => callback(response)); return req;
  };
  config.downloadImpl = (spec, destination) => download(spec, destination, { request });
  await main(['setup'], config);
  assert.equal(requests, 2);
  assert.doesNotMatch(config.output.join(''), /https?:|signature|secret-fixture/);
});

test('Windows ZIP setup follows the same prepare/check contract without starting the app', async t => {
  if (process.platform !== 'win32') return t.skip('Windows ZIP requires Windows native bsdtar');
  const area = await owned(t), config = { ...options(area, fixture('win32')), platform: 'win32' };
  await main(['setup'], config);
  config.downloadImpl = () => assert.fail('prepared Windows check must not download');
  await withoutWrites(() => main(['setup', '--check'], config));
});

test('cached setup/check performs complete validation without network, extraction, writes or spawn', async t => {
  const area = await owned(t), config = options(area);
  await main(['setup'], config);
  config.downloadImpl = () => assert.fail('cached check/setup must not download');
  config.extractImpl = () => assert.fail('cached check/setup must not extract');
  for (const argv of [['setup', '--check'], ['setup']]) {
    config.output.length = 0;
    await withoutWrites(() => main(argv, config));
    assert.deepEqual(config.output, ['Stackbite: Validating runtime files...\n', 'Stackbite: Pinned runtime is ready.\n']);
  }
});

test('missing cache/check is read-only even with missing parents or a different release cache', async t => {
  const area = await owned(t), config = options(area);
  config.downloadImpl = () => assert.fail('check must not download');
  for (const cache of [path.join(area, 'missing', 'nested'), area]) {
    await withoutWrites(() => assert.rejects(main(['setup', '--check'], { ...config, cache }), /not cached; run stackbite setup/));
  }
  assert.deepEqual(await fs.readdir(area), []);
});

test('setup --help and -h print the usage offline and exit 0', async t => {
  const area = await owned(t), config = options(area);
  config.downloadImpl = () => assert.fail('help must not download');
  for (const flag of ['--help', '-h']) {
    assert.deepEqual(parseSetup(['setup', flag]), { help: true });
    const stdout = [];
    const result = await withoutWrites(() => main(['setup', flag], { ...config, stdout: { write: text => stdout.push(text) } }));
    assert.deepEqual(result, { code: 0, signal: null });
    assert.deepEqual(stdout, ['Usage: stackbite setup [--check]\n']);
    assert.deepEqual(config.output, []);
  }
  assert.deepEqual(await fs.readdir(area), []);
});

test('invalid setup arguments fail before cache access or download', async t => {
  const area = await owned(t), config = options(area);
  await withoutWrites(() => assert.rejects(main(['setup', '--check', 'room'], config), /Usage/));
  assert.deepEqual(await fs.readdir(area), []);
});

test('failed setup cleans its staging, publishes nothing and can be retried', async t => {
  const area = await owned(t), config = options(area);
  await assert.rejects(main(['setup'], { ...config, downloadImpl: async (_, destination) => {
    await fs.writeFile(destination, 'partial fixture'); throw new Error('owned download interrupted');
  } }), /interrupted/);
  await assert.rejects(fs.lstat(config.runtime), { code: 'ENOENT' });
  assert.doesNotMatch(config.output.join(''), /ready/);
  await main(['setup'], config);
  assert.equal((await fs.readdir(config.runtime)).length, 1);
});

test('concurrent setups publish one validated runtime and leave unrelated staging intact', async t => {
  const area = await owned(t), config = options(area);
  await fs.mkdir(config.runtime);
  const unrelated = path.join(config.runtime, '.install-not-owned');
  await fs.mkdir(unrelated); await fs.writeFile(path.join(unrelated, 'receipt'), 'keep');
  await Promise.all([main(['setup'], config), main(['setup'], config)]);
  assert.equal((await fs.readdir(config.runtime)).length, 2);
  assert.equal(await fs.readFile(path.join(unrelated, 'receipt'), 'utf8'), 'keep');
  await main(['setup', '--check'], config);
});

test('cached check and warm launch reject same-size tampering with restored timestamps', async t => {
  const area = await owned(t), value = fixture(), config = options(area, value);
  await main(['setup'], config);
  const installed = await ensureBinary(releaseSpec(value.manifest, 'linux', 'x64'), config);
  const file = path.join(installed.home, 'runtime', 'owned.txt'), before = await fs.stat(file);
  await fs.writeFile(file, Buffer.alloc(before.size, 65)); await fs.utimes(file, before.atime, before.mtime);
  config.downloadImpl = () => assert.fail('corrupt cache must not be replaced');
  for (const argv of [['setup', '--check'], ['setup'], ['--status']]) {
    config.output.length = 0;
    await assert.rejects(main(argv, config), /file SHA-256 mismatch/);
    assert.doesNotMatch(config.output.join(''), /ready/);
  }
  assert.deepEqual(await fs.readFile(file), Buffer.alloc(before.size, 65));
});

test('check accepts a cache junction, refuses a linked durable runtime, and rejects unexpected payload files', async t => {
  const area = await owned(t), config = options(area);
  await main(['setup'], config);
  const [name] = await fs.readdir(config.runtime);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  const cache = path.join(area, 'cache link with spaces'), runtime = path.join(area, 'runtime link with spaces');
  await fs.mkdir(config.cache); await fs.symlink(config.cache, cache, kind); await fs.symlink(config.runtime, runtime, kind);
  await withoutWrites(() => main(['setup', '--check'], { ...config, cache }));
  await withoutWrites(() => assert.rejects(main(['setup', '--check'], { ...config, runtime }), /link or non-directory/));
  await fs.writeFile(path.join(config.runtime, name, 'extra'), 'unlisted');
  await withoutWrites(() => assert.rejects(main(['setup', '--check'], config), /disagree with pinned manifest/));
  await withoutWrites(() => assert.rejects(main(['setup', '--check'], { ...config, cache }), /disagree with pinned manifest/));
});

test('warm launches stay quiet and preserve native arguments containing setup', async t => {
  const area = await owned(t), config = options(area);
  await main(['setup'], config); config.output.length = 0;
  const argv = ['room', 'setup', '--check'];
  config.downloadImpl = () => assert.fail('warm launch must not download');
  config.spawnImpl = (executable, args, settings) => {
    assert.deepEqual(args, argv); assert.equal(settings.env.STACKBITE_STATE_DIR, config.environment.STACKBITE_STATE_DIR);
    const child = new EventEmitter(); child.kill = () => {};
    queueMicrotask(() => child.emit('exit', 9, null)); return child;
  };
  assert.deepEqual(await main(argv, config), { code: 9, signal: null });
  assert.deepEqual(config.output, []);
});

test('real npm entrypoint check fails offline without creating cache or state', async t => {
  const area = await owned(t);
  const environment = { ...process.env, HOME: area, USERPROFILE: area, XDG_DATA_HOME: path.join(area, 'data'),
    LOCALAPPDATA: area, XDG_CACHE_HOME: area, STACKBITE_STATE_DIR: path.join(area, 'state') };
  delete environment.STACKBITE_DEBUG;
  const check = env => spawnSync(process.execPath, [path.resolve(__dirname, '../bin/stackbite.js'), 'setup', '--check'],
    { env, encoding: 'utf8', timeout: 5000 });
  const result = check(environment);
  assert.equal(result.status, 1); assert.equal(result.stdout, '');
  const shipped = require('../release.json');
  const hostPinned = Boolean(shipped.platforms?.[`${process.platform}-${process.arch}`]);
  assert.match(result.stderr, hostPinned ? /not cached; run stackbite setup/ : /Invalid pinned release asset/);
  if (hostPinned) assert.match(result.stderr, /\[STACKBITE_NOT_CACHED\]/);
  assert.doesNotMatch(result.stderr, /\n    at /);
  const debug = check({ ...environment, STACKBITE_DEBUG: '1' });
  assert.equal(debug.status, 1);
  assert.match(debug.stderr, /\n    at /);
  assert.deepEqual(await fs.readdir(area), []);
});

test('cache defaults are local and existing platform overrides remain honored', () => {
  const home = path.resolve('owned-home');
  assert.equal(cacheDirectory({}, 'linux', home), path.join(home, '.cache', 'stackbite'));
  assert.equal(cacheDirectory({ HOME: home, XDG_CACHE_HOME: path.join(home, 'xdg') }, 'linux'), path.join(home, 'xdg', 'stackbite'));
  assert.equal(cacheDirectory({ LOCALAPPDATA: home }, 'win32'), path.join(home, 'Stackbite', 'cache'));
  assert.equal(cacheDirectory({ USERPROFILE: home, HOME: path.join(home, 'other') }, 'win32'),
    path.join(home, 'AppData', 'Local', 'Stackbite', 'cache'));
});

test('setup through selected home and cache aliases preserves managed guards', async t => {
  const area = await owned(t), real = path.join(area, 'real home'), alias = path.join(area, 'home alias with spaces');
  await fs.mkdir(real);
  await fs.symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const value = fixture(), config = options(area, value);
  config.environment = { HOME: alias, USERPROFILE: alias, XDG_DATA_HOME: path.join(alias, 'data') };
  config.cache = path.join(alias, 'cache');
  await main(['setup'], config);
  await main(['setup', '--check'], config);
  const installed = await ensureBinary(releaseSpec(value.manifest, 'linux', 'x64'), config);
  await fs.writeFile(path.join(installed.home, 'runtime', 'owned.txt'), 'tampered');
  await assert.rejects(main(['setup', '--check'], config), /file SHA-256 mismatch/);
  const managed = path.join(real, 'data', 'stackbite', '.stackbite-update');
  await fs.rm(path.dirname(managed), { recursive: true, force: true });
  await fs.rm(config.runtime, { recursive: true, force: true });
  await fs.mkdir(path.dirname(managed), { recursive: true });
  await fs.symlink(real, managed, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(main(['setup'], config), /link or non-directory/);
});

test('aliased home still rejects a replaced installation preparation lock', async t => {
  const area = await owned(t), real = path.join(area, 'real home'), alias = path.join(area, 'home alias with spaces');
  await fs.mkdir(real);
  await fs.symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const value = fixture(), config = options(area, value);
  config.environment = { HOME: alias, USERPROFILE: alias, XDG_DATA_HOME: path.join(alias, 'data') };
  config.cache = path.join(alias, 'cache');
  config.downloadImpl = async (_, destination) => {
    const lock = path.join(real, 'data', 'stackbite', '.stackbite-update', 'update.lock');
    await fs.rename(lock, lock + '.old');
    await fs.writeFile(lock, 'replacement');
    await fs.writeFile(destination, value.bytes, { flag: 'wx' });
  };
  await assert.rejects(main(['setup'], config), /Installation changed while staging/);
  await assert.rejects(fs.lstat(config.cache), { code: 'ENOENT' });
});

test('setup with a linked ~/.local installs at the link target and keeps the link', async t => {
  const area = await owned(t), home = path.join(area, 'home'), target = path.join(area, 'dot local target');
  const kind = process.platform === 'win32' ? 'junction' : 'dir', link = path.join(home, '.local');
  await fs.mkdir(home); await fs.mkdir(target);
  await fs.symlink(target, link, kind);
  const config = options(area);
  config.environment = { HOME: home, USERPROFILE: home };
  await main(['setup'], config);
  await main(['setup', '--check'], config);
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
  assert.equal((await fs.readdir(config.runtime)).length, 1);
  const managed = path.join(target, 'share', 'stackbite', '.stackbite-update');
  await fs.rm(path.dirname(managed), { recursive: true, force: true });
  await fs.rm(config.runtime, { recursive: true, force: true });
  await fs.mkdir(path.dirname(managed), { recursive: true });
  await fs.symlink(target, managed, kind);
  await assert.rejects(main(['setup'], config), /link or non-directory/);
});

test('setup and --version name what an unfinished removal waits for and the command that finishes it', async t => {
  const area = await owned(t), packageRoot = path.resolve(__dirname, '../../..');
  const entry = path.join(packageRoot, 'packaging', 'npm', 'bin', 'stackbite.js');
  assert.ok((await fs.lstat(entry)).isFile());
  assert.ok(require('../../../package.json').files.some(name => 'packaging/npm/bin/stackbite.js'.startsWith(name)), 'packed');
  const root = path.join(area, 'data', 'stackbite'), state = path.join(area, "o'state");
  await fs.mkdir(root, { recursive: true });
  const config = options(area);
  config.runtime = path.join(root, 'app');
  config.environment = { HOME: area, USERPROFILE: area, XDG_DATA_HOME: path.join(area, 'data'), STACKBITE_STATE_DIR: state };
  config.downloadImpl = () => assert.fail('a removal in progress downloaded');
  const integration = { kind: 'integration', provider: 'cursor', reason: 'Refusing linked/reparse path: /home/u/.cursor' };
  const journal = changes => fs.writeFile(path.join(root, '.stackbite-uninstall.json'), JSON.stringify({ schema: 'stackbite.uninstall.v1',
    phase: 'stopped', state, remove_data: true, remaining: [integration], install_identity: { root, incarnation: 'a'.repeat(32) }, ...changes }));
  const install = ` Then install again with \`npm install --global stackbite@${require('../../../package.json').version}\` and \`stackbite setup\`.`;
  const told = async expected => {
    await assert.rejects(main(['setup'], config), { message: expected });
    const stdout = [];
    config.output.length = 0;
    assert.deepEqual(await main(['--version'], { ...config, stdout: { write: text => stdout.push(text) } }), { code: 0, signal: null });
    assert.match(stdout.join(''), /^Stackbite \d/);
    assert.deepEqual(config.output, [`Stackbite: ${expected}\n`]);
  };
  const start = 'Stackbite removal is in progress and has not finished.', command = `node "${entry}" uninstall --keep-data`;
  await journal({});
  await told(`${start} Waiting for: cursor integration (Refusing linked/reparse path: /home/u/.cursor). To finish it and keep the Rooms and Seats `
    + `that are still there, run \`${command}\`. To remove them too, leave out \`--keep-data\`.` + install);
  await journal({ remove_data: false, remaining: [1, 2, 3, 4, 5].map(id => ({ kind: 'file', path: '/f' + id, reason: 'changed' })) });
  await told(`${start} Waiting for: /f1 (changed), /f2 (changed), /f3 (changed) and 2 more. To finish it, run \`${command}\`.` + install);
  config.environment.STACKBITE_STATE_DIR = path.join(area, 'other');
  await journal({ remove_data: false, remaining: [] });
  await told(`${start} It belongs to the state directory ${state}. To finish it, run \`STACKBITE_STATE_DIR='${state.replace("'", "'\\''")}' ${command}\`.` + install);
  const { removalNotice } = require('../lib/bootstrap/admission');
  await fs.mkdir(path.join(area, 'local'));
  await fs.rename(root, path.join(area, 'local', 'Stackbite'));
  const windows = path.join(area, 'local', 'Stackbite');
  await fs.writeFile(path.join(windows, '.stackbite-uninstall.json'), JSON.stringify({ schema: 'stackbite.uninstall.v1', phase: 'stopped', state,
    remove_data: false, install_identity: { root: windows, incarnation: 'a'.repeat(32) } }));
  assert.ok((await removalNotice({ LOCALAPPDATA: path.join(area, 'local'), STACKBITE_STATE_DIR: area }, 'win32'))
    .includes(`run \`$env:STACKBITE_STATE_DIR='${state.replace("'", "''")}'; ${command}\``));
});
