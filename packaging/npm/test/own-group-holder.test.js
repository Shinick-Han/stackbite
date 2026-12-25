'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const registration = require('../lib/uninstall-registration');
const proof = require('../lib/payload-proof');
const { followLayoutLink, SHARED_HOLDER } = registration;

const posix = { skip: process.platform === 'win32' };
// Ubuntu and Fedora give each user a group of the same number; macOS (501/20) does not.
const ownGroup = () => process.geteuid() === process.getegid();

async function area(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sbog-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

for (const [name, privateMode] of [['uninstall-registration', registration.privateMode], ['payload-proof', proof.privateMode]]) {
  test(`${name}: group write is private only for the user's own group and never with other write`, () => {
    const info = (mode, gid) => ({ mode: 0o40000 | mode, uid: 1000, gid });
    assert.equal(privateMode(info(0o755, 1000), 1000, 1000), true);
    assert.equal(privateMode(info(0o775, 1000), 1000, 1000), true, 'own group: uid 1000 / gid 1000');
    assert.equal(privateMode(info(0o777, 1000), 1000, 1000), false);
    assert.equal(privateMode(info(0o757, 1000), 1000, 1000), false);
    assert.equal(privateMode(info(0o755, 20), 501, 20), true);
    assert.equal(privateMode(info(0o775, 20), 501, 20), false, 'macOS staff: uid 501 / gid 20');
    assert.equal(privateMode(info(0o775, 2000), 1000, 1000), false, 'a shared group on the directory');
    assert.equal(privateMode(info(0o775, 1000), 0, 1000), false, 'effective uid differs from the group');
    assert.equal(privateMode(info(0o775, 0), 1000, 1000), false, 'root:root seen by a user');
    assert.equal(privateMode(info(0o775, 0), 0, 0), true, 'root in its own group');
    assert.equal(privateMode(info(0o777, 0), 0, 0), false);
  });
}

test('a link in a 0775 directory is followed only when its group is the user\'s own', posix, async t => {
  const root = await area(t), real = path.join(root, 'real'), holder = path.join(root, 'holder'), alias = path.join(holder, 'alias');
  await fs.mkdir(real);
  await fs.mkdir(holder);
  await fs.symlink(real, alias);
  const followed = { resolved: path.join(real, 'leaf'), links: 1 };
  const refused = error => error.code === 'STACKBITE_LINK_REFUSED' && error.link === alias && error.reason === SHARED_HOLDER;
  await fs.chmod(holder, 0o775);
  if (ownGroup()) assert.deepEqual(await followLayoutLink(path.join(alias, 'leaf')), followed);
  else await assert.rejects(followLayoutLink(path.join(alias, 'leaf')), refused);
  await fs.chmod(holder, 0o777);
  await assert.rejects(followLayoutLink(path.join(alias, 'leaf')), refused);
  await fs.chmod(holder, 0o1777);
  assert.deepEqual(await followLayoutLink(path.join(alias, 'leaf')), followed);
});

test('a 0775 proof store is used only when its group is the user\'s own', posix, async t => {
  const root = await area(t), update = path.join(root, '.stackbite-update'), store = path.join(update, 'package-proof');
  await fs.mkdir(store, { recursive: true });
  for (const directory of [root, update, store]) await fs.chmod(directory, 0o775);
  assert.equal(proof.select({}, root)?.store ?? null, ownGroup() ? store : null);
  for (const mode of [0o777, 0o1777]) {
    await fs.chmod(store, mode);
    assert.equal(proof.select({}, root), null, mode.toString(8));
  }
  await fs.chmod(store, 0o755);
  for (const mode of [0o777, 0o1777]) {
    await fs.chmod(update, mode);
    assert.equal(proof.select({}, root), null, mode.toString(8));
  }
});
