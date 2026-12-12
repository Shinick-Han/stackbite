'use strict';
// The user's HOME is a link (an automounted or relocated home): this package
// spells the layout as given, while the engine resolves it once and records
// real paths. Both must name one installation at every place that compares
// them, and a link that is not the user's own is still refused.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { main } = require('./fixtures').bootstrap;
const { resumeWithoutRuntime, followLayoutLink } = require('../lib/uninstall-registration');
const { fixture } = require('./fixtures');

const platform = process.platform, windows = platform === 'win32';
const kind = windows ? 'junction' : 'dir';
const posix = { skip: windows && 'POSIX link ownership' };
const OLD = 'a'.repeat(32), CURRENT = 'b'.repeat(32);

// HOME is `alias`, a link to `real`; every product directory is derived from it.
async function linkedHome(t) {
  const area = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sblh-')));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const real = path.join(area, 'volume', 'home'), alias = path.join(area, 'home');
  await fs.mkdir(real, { recursive: true });
  await fs.symlink(real, alias, kind);
  const data = home => windows ? path.join(home, 'AppData', 'Local', 'Stackbite') : path.join(home, '.local', 'share', 'stackbite');
  const environment = windows ? { USERPROFILE: alias, LOCALAPPDATA: path.join(alias, 'AppData', 'Local') } : { HOME: alias };
  for (const [key, value] of Object.entries(process.env)) if (['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT'].includes(key.toUpperCase())) environment[key] = value;
  const value = fixture(platform);
  const name = windows ? `${value.manifest.version}-${value.manifest.commit.slice(0, 12)}` : value.root;
  await fs.mkdir(data(real), { recursive: true });
  return { area, real, alias, environment, value, root: data(alias), realRoot: data(real), name,
    realPath: spelled => path.join(real, path.relative(alias, spelled)) };
}
// The engine double works where the engine does: at the real paths.
function engine(c, calls, record = async () => {}) {
  return (executable, argv, config) => {
    calls.push({ executable, argv, environment: config.env });
    const child = new EventEmitter();
    (async () => {
      if (argv[0] !== '--record-install') return 2;
      const [, target, , source] = argv;
      if (source && source !== target) {
        await fs.mkdir(path.dirname(c.realPath(target)), { recursive: true });
        await fs.rename(source, c.realPath(target));
      }
      await record(c.realPath(target));
      return 0;
    })().then(code => child.emit('exit', code, null), error => child.emit('error', error));
    return child;
  };
}
function settings(c, calls, extra = {}) {
  return { manifest: c.value.manifest, platform, arch: platform === 'darwin' ? 'arm64' : 'x64', environment: c.environment, progress: () => {},
    stdout: { write: () => {} }, stderr: { write: () => {} },
    downloadImpl: async (spec, archive) => fs.writeFile(archive, c.value.bytes, { flag: 'wx' }),
    spawnImpl: engine(c, calls), ...extra };
}
const journalOf = root => path.join(root, '.stackbite-uninstall.json');

test('a finished removal the engine recorded under the real root admits the next installation', async t => {
  const c = await linkedHome(t), calls = [];
  await fs.writeFile(path.join(c.realRoot, 'default-install.json'), JSON.stringify({ installation_id: CURRENT }));
  const record = root => fs.writeFile(journalOf(c.realRoot), JSON.stringify({ schema: 'stackbite.uninstall.v1', phase: 'complete',
    accepted: true, install_identity: { root, incarnation: OLD } }));
  await record(c.realRoot);
  assert.deepEqual(await main(['setup'], settings(c, calls)), { code: 0, signal: null });
  const target = path.join(c.root, 'app', c.name);
  assert.deepEqual(calls.map(call => call.argv), [['--record-install', target, '-', calls[0].argv[3], 'cache']]);
  // The baseline is spelled as this package reaches the root; the engine resolves it.
  assert.deepEqual(JSON.parse(calls[0].environment.STACKBITE_INSTALL_BASELINE), { root: c.root, incarnation: CURRENT });
  assert.equal((await fs.lstat(c.alias)).isSymbolicLink(), true);
  assert.deepEqual(await fs.readdir(path.join(c.realRoot, 'app')), [c.name]);
  // A journal of another directory is not this installation's.
  await fs.rm(path.join(c.realRoot, 'app'), { recursive: true });
  await record(path.join(c.real, 'elsewhere'));
  await assert.rejects(main(['setup'], settings(c, calls, { downloadImpl: () => assert.fail('foreign journal downloaded') })),
    /Invalid removal installation identity/);
});

test('an accepted removal recorded under the real root continues with a private pinned runtime', posix, async t => {
  const c = await linkedHome(t), calls = [];
  await fs.writeFile(path.join(c.realRoot, 'default-install.json'),
    JSON.stringify({ installation_id: CURRENT, home: path.join(c.area, 'old-payload'), state: path.join(c.area, 'state') }));
  await fs.writeFile(journalOf(c.realRoot), JSON.stringify({ schema: 'stackbite.uninstall.v1', request_id: 'linked-home',
    phase: 'prepared', accepted: true, removal_requested: true, remaining: [], recovery_command: null,
    install_identity: { root: c.realRoot, incarnation: CURRENT } }));
  const before = await fs.readFile(journalOf(c.realRoot));
  assert.deepEqual(await main(['uninstall'], settings(c, calls, { cache: path.join(c.area, 'cache') })), { code: 2, signal: null });
  assert.deepEqual(calls.map(call => call.argv), [['uninstall']]);
  assert.equal(path.dirname(path.dirname(path.dirname(calls[0].executable))), path.dirname(path.dirname(calls[0].environment.STACKBITE_HOME)));
  assert.deepEqual(await fs.readFile(journalOf(c.realRoot)), before);
  assert.deepEqual((await fs.readdir(c.realRoot)).sort(), ['.stackbite-uninstall.json', 'default-install.json']);
});

test('a former-host cache selection moves under the locator state reached through the link', async t => {
  const c = await linkedHome(t), calls = [];
  const former = path.join(c.area, 'hostA-cache', 'stackbite', 'v1-' + 'd'.repeat(64));
  const durable = path.join(c.root, 'app', c.name), state = path.join(c.alias, 'state');
  for (const home of [former, c.realPath(durable)]) {
    for (const [name, bytes] of Object.entries(c.value.files)) {
      await fs.mkdir(path.dirname(path.join(home, name)), { recursive: true });
      await fs.writeFile(path.join(home, name), bytes, { mode: name === c.value.image ? 0o755 : 0o644 });
    }
  }
  const locator = path.join(c.realRoot, 'default-install.json');
  const saved = { home: former, state: c.realPath(state), installation_id: CURRENT };
  await fs.writeFile(locator, JSON.stringify(saved));
  const moved = settings(c, calls, { environment: { ...c.environment, STACKBITE_STATE_DIR: state },
    spawnImpl: engine(c, calls, async target => fs.writeFile(locator, JSON.stringify({ ...saved, home: target }))) });
  await main(['--status'], moved);
  assert.deepEqual(calls.map(call => call.argv), [['--record-install', durable, '-', durable, 'cache'], ['--status']]);
  // Another state, existing or not, is still a per-run override.
  await fs.writeFile(locator, JSON.stringify(saved));
  calls.length = 0;
  await main(['--status'], settings(c, calls, { environment: { ...c.environment, STACKBITE_STATE_DIR: path.join(c.alias, 'run-state') } }));
  assert.deepEqual(calls.map(call => call.argv), [['--status']]);
});

test('a missing runtime resumes the capsule the engine pinned under the real root', posix, async t => {
  const c = await linkedHome(t);
  const journal = journalOf(c.realRoot), helper = journal.replace(/\.json$/, '.sh'), capsule = journal.replace(/\.json$/, '.cleanup');
  const pin = async (file, text) => { await fs.writeFile(file, text); return { path: file, sha256: createHash('sha256').update(text).digest('hex') }; };
  const record = { schema: 'stackbite.uninstall.v1', accepted: true, processes_settled: true, request_id: 'linked-home',
    install_identity: { root: c.realRoot, incarnation: CURRENT }, recovery_command: ['sh', helper],
    helper_files: [await pin(helper, '#!/bin/sh\n# inert test capsule\n'), await pin(capsule, 'inert native capsule')] };
  await fs.writeFile(journal, JSON.stringify(record));
  const before = await fs.readFile(journal);
  const calls = [], launch = async (...args) => { calls.push(args.slice(0, 2)); return { code: 2, signal: null }; };
  const options = { platform: 'linux' };
  assert.deepEqual(await resumeWithoutRuntime(['uninstall'], c.environment, launch, options), { code: 2, signal: null });
  assert.deepEqual(calls, [['sh', [helper]]]);
  assert.deepEqual(await fs.readFile(journal), before);
  // The pins are still exact: a changed capsule is preserved, another root is not this removal.
  await fs.writeFile(helper, 'replaced');
  await assert.rejects(resumeWithoutRuntime(['uninstall'], c.environment, launch, options), /capsule changed/);
  await fs.writeFile(journal, JSON.stringify({ ...record, install_identity: { root: c.root, incarnation: CURRENT } }));
  assert.equal(await resumeWithoutRuntime(['uninstall'], c.environment, launch, options), null);
  assert.equal(calls.length, 1);
});

test('a link others can rewrite is not followed: the journal behind it is never resumed', posix, async t => {
  const c = await linkedHome(t);
  const shared = path.join(c.area, 'shared'), alias = path.join(shared, 'home');
  await fs.mkdir(shared);
  await fs.symlink(c.real, alias, kind);
  await fs.chmod(shared, 0o777);
  const journal = journalOf(c.realRoot), helper = journal.replace(/\.json$/, '.sh');
  await fs.writeFile(helper, '#!/bin/sh\n');
  await fs.writeFile(journal, JSON.stringify({ schema: 'stackbite.uninstall.v1', accepted: true, processes_settled: true,
    install_identity: { root: c.realRoot, incarnation: CURRENT }, recovery_command: ['sh', helper],
    helper_files: [{ path: helper, sha256: createHash('sha256').update('#!/bin/sh\n').digest('hex') }] }));
  await assert.rejects(followLayoutLink(path.join(alias, 'leaf')),
    error => error.code === 'STACKBITE_LINK_REFUSED' && error.link === alias && /can be rewritten by another user/.test(error.message));
  await assert.rejects(resumeWithoutRuntime(['uninstall'], { HOME: alias }, () => assert.fail('launched'), { platform: 'linux' }),
    /Unsafe removal journal/);
  // A sticky holder (/tmp) is the user's own again: only an entry's owner can replace it.
  await fs.chmod(shared, 0o1777);
  assert.deepEqual(await followLayoutLink(path.join(alias, 'leaf')), { resolved: path.join(c.real, 'leaf'), links: 1 });
});

// The ownership rule covers the whole selected layout, not only the root's own
// name: nothing is created through a HOME or XDG link the engine rejects.
test('a first install refuses an untrusted HOME or XDG link before creating control data', posix, async t => {
  const c = await linkedHome(t), shared = path.join(c.area, 'shared'), xdg = path.join(c.area, 'xdg');
  await fs.mkdir(shared);
  await fs.mkdir(xdg);
  await fs.symlink(c.real, path.join(shared, 'home'));
  await fs.symlink(xdg, path.join(shared, 'data'));
  await fs.chmod(shared, 0o777);
  const refused = environment => assert.rejects(main(['setup'], settings(c, [], { environment,
    downloadImpl: () => assert.fail('untrusted layout downloaded'), spawnImpl: () => assert.fail('untrusted layout launched') })),
  /Not following link .*can be rewritten by another user/);
  await refused({ ...c.environment, HOME: path.join(shared, 'home') });
  await refused({ ...c.environment, XDG_DATA_HOME: path.join(shared, 'data') });
  assert.deepEqual(await fs.readdir(c.realRoot), []);
  assert.deepEqual(await fs.readdir(xdg), []);
  assert.deepEqual((await fs.readdir(c.real)).sort(), ['.local']);
});

// The control file lives in the verified directory; the baseline names it as
// spelled, so a link retargeted while staging is a changed installation.
test('a HOME link retargeted while staging is refused and nothing is published behind it', posix, async t => {
  const c = await linkedHome(t), other = path.join(c.area, 'other');
  await fs.mkdir(other);
  await assert.rejects(main(['setup'], settings(c, [], {
    async downloadImpl(spec, archive) {
      await fs.unlink(c.alias);
      await fs.symlink(other, c.alias);
      await fs.writeFile(archive, c.value.bytes, { flag: 'wx' });
    },
    spawnImpl: () => assert.fail('retargeted layout launched') })), /Installation changed while staging/);
  assert.deepEqual(await fs.readdir(other), []);
  assert.deepEqual(await fs.readdir(path.join(c.realRoot, '.stackbite-update')), ['update.lock']);
});

test('the engine rule resolves chains, relative targets and absent tails as the engine does', posix, async t => {
  const c = await linkedHome(t);
  await fs.symlink('home', path.join(c.area, 'second'), kind);
  assert.deepEqual(await followLayoutLink(path.join(c.area, 'second', 'absent', 'leaf')),
    { resolved: path.join(c.real, 'absent', 'leaf'), links: 2 });
  assert.deepEqual(await followLayoutLink(path.join(c.real, 'plain')), { resolved: path.join(c.real, 'plain'), links: 0 });
  await fs.symlink('loop-b', path.join(c.area, 'loop-a'));
  await fs.symlink('loop-a', path.join(c.area, 'loop-b'));
  await assert.rejects(followLayoutLink(path.join(c.area, 'loop-a', 'leaf')), /more than 40 links/);
});
