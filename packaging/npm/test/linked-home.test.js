'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { main } = require('./fixtures').bootstrap;
const { followLayoutLink } = require('../lib/bootstrap/layout-link');
const { fixture } = require('./fixtures');

const platform = process.platform, windows = platform === 'win32';
const kind = windows ? 'junction' : 'dir';
const posix = { skip: windows && 'POSIX link ownership' };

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
test('a link others can rewrite is not followed; one in a sticky directory is', posix, async t => {
  const c = await linkedHome(t);
  const shared = path.join(c.area, 'shared'), alias = path.join(shared, 'home');
  await fs.mkdir(shared);
  await fs.symlink(c.real, alias, kind);
  await fs.chmod(shared, 0o777);
  await assert.rejects(followLayoutLink(path.join(alias, 'leaf')),
    error => error.code === 'STACKBITE_LINK_REFUSED' && error.link === alias && /can be rewritten by another user/.test(error.message));
  await fs.chmod(shared, 0o1777);
  assert.deepEqual(await followLayoutLink(path.join(alias, 'leaf')), { resolved: path.join(c.real, 'leaf'), links: 1 });
});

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
  assert.deepEqual(await fs.readdir(c.realRoot), []);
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
