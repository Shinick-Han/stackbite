'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { judgeWindowsLink, readWindowsOwners, OTHER_OWNER, SHARED_HOLDER } = require('../lib/uninstall-registration');

const windows = process.platform !== 'win32' && 'Windows owners';
const SYSTEM = 'S-1-5-18', ADMINISTRATORS = 'S-1-5-32-544';
const TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
const USER = 'S-1-5-21-1-2-3-1001', OTHER = 'S-1-5-21-1-2-3-1002';
// This process's environment without the named variables, however they are spelled.
const without = (...names) => Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !names.some(dropped => dropped.toLowerCase() === name.toLowerCase())));
const fixed = (user, owner, holderOwner) => ({ read: async () => ({ user, owners: [owner, holderOwner] }) });

test('the reasons are the engine\'s own', async () => {
  const root = path.resolve(__dirname, '../../..');
  if (!existsSync(path.join(root, 'rust/Cargo.toml'))) {
    assert.ok(!existsSync(path.join(root, 'rust')) && existsSync(path.join(root, 'install.sh'))
      && existsSync(path.join(root, 'install.ps1')), 'Unexpected checkout layout');
    const source = await fs.readFile(path.join(__dirname, '../lib/uninstall-registration.js'), 'utf8');
    assert.ok(source.includes("const OTHER_OWNER = 'the link is owned by another user';"));
    assert.ok(source.includes("const SHARED_HOLDER = 'the directory holding the link can be rewritten by another user';"));
    assert.ok(source.includes(`const TRUSTED_INSTALLER = '${TRUSTED_INSTALLER}';`));
    return;
  }
  const engine = await fs.readFile(path.join(root, 'rust/crates/private-files/src/layout_link.rs'), 'utf8');
  for (const reason of [OTHER_OWNER, SHARED_HOLDER]) assert.ok(engine.includes(JSON.stringify(reason)), reason);
  assert.ok(engine.includes(JSON.stringify(TRUSTED_INSTALLER)));
});

test('a link and holder of this user or the system are followed; any other owner is refused', async () => {
  for (const owner of [USER, SYSTEM, ADMINISTRATORS, TRUSTED_INSTALLER]) {
    for (const holder of [USER, SYSTEM, ADMINISTRATORS, TRUSTED_INSTALLER]) {
      assert.deepEqual(await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(USER, owner, holder)),
        { owner, holderOwner: holder, reason: null, detail: null });
    }
  }
  const foreign = await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(USER, OTHER, USER));
  assert.equal(foreign.reason, OTHER_OWNER);
  assert.equal(foreign.owner, OTHER);
  assert.match(foreign.detail, new RegExp(`owned by ${OTHER}, not by ${USER}`));
  // Users, Everyone and Authenticated Users are not the system.
  for (const group of ['S-1-5-32-545', 'S-1-1-0', 'S-1-5-11']) {
    assert.equal((await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(USER, group, USER))).reason, OTHER_OWNER);
  }
  const shared = await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(USER, USER, OTHER));
  assert.deepEqual([shared.reason, shared.owner, shared.holderOwner], [SHARED_HOLDER, USER, OTHER]);
  // The link's owner is judged first, as in the engine.
  assert.equal((await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(USER, OTHER, OTHER))).reason, OTHER_OWNER);
});

test('an owner that cannot be read is not trusted', async () => {
  assert.deepEqual(await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(USER, null, USER)),
    { owner: null, holderOwner: USER, reason: OTHER_OWNER, detail: 'the owner of the link could not be read' });
  assert.equal((await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(USER, USER, null))).reason, SHARED_HOLDER);
  // Without this user's identity only the system's links remain trusted.
  assert.equal((await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(null, USER, SYSTEM))).reason, OTHER_OWNER);
  assert.equal((await judgeWindowsLink('C:\\a\\l', 'C:\\a', fixed(null, SYSTEM, ADMINISTRATORS))).reason, null);
  const failed = await judgeWindowsLink('C:\\a\\l', 'C:\\a', { read: async () => { throw new Error('no reader'); } });
  assert.deepEqual(failed, { owner: null, holderOwner: null, reason: OTHER_OWNER, detail: 'no reader' });
  // Nothing is started for operands the reader cannot name, or without a system directory.
  assert.equal((await judgeWindowsLink('relative\\l', 'relative')).reason, OTHER_OWNER);
  assert.equal((await judgeWindowsLink('C:\\a|b\\l', 'C:\\a|b')).reason, OTHER_OWNER);
  assert.match((await judgeWindowsLink('C:\\a\\l', 'C:\\a', { environment: {} })).detail, /SystemRoot/);
});

// A junction needs no privilege. Its target is a system directory, so the
// link and what it names have different owners.
test('a real junction of this user is followed by its own owner, not its target\'s', { skip: windows }, async t => {
  const area = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-layout-owner-'));
  const link = path.join(area, 'alias'), target = process.env.SystemRoot;
  await fs.symlink(target, link, 'junction');
  // The junction goes first and by itself: nothing is ever removed through it.
  t.after(async () => { await fs.rmdir(link); await fs.rm(area, { recursive: true }); });
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);

  const { user, owners: [linkOwner, holderOwner, targetOwner, absent] } =
    await readWindowsOwners([link, area, target, path.join(area, 'absent')]);
  assert.match(user, /^S-1-5-21-/);
  assert.equal(absent, null);
  // Elevated processes create objects owned by Administrators.
  assert.ok([user, ADMINISTRATORS].includes(linkOwner), linkOwner);
  assert.equal(holderOwner, linkOwner);
  assert.ok([TRUSTED_INSTALLER, SYSTEM, ADMINISTRATORS].includes(targetOwner), targetOwner);
  if (linkOwner === user) assert.notEqual(targetOwner, linkOwner);

  assert.deepEqual(await judgeWindowsLink(link, area), { owner: linkOwner, holderOwner, reason: null, detail: null });
  // A Git Bash style environment spells the variable differently.
  assert.equal((await judgeWindowsLink(link, area, { environment: { ...without('SystemRoot', 'windir'), SYSTEMROOT: target } })).reason, null);

  if (linkOwner !== user) return t.diagnostic('elevated: the junction is owned by Administrators; another-user cases not run');
  // The same real owners seen by another user: the link is not theirs, and
  // the system-owned target does not make it so.
  const asOther = { read: async (paths, options) => ({ ...await readWindowsOwners(paths, options), user: OTHER }) };
  const refused = await judgeWindowsLink(link, area, asOther);
  assert.deepEqual([refused.reason, refused.owner], [OTHER_OWNER, user]);
  // A system directory is a private holder; a user's directory is not one for another user.
  assert.equal((await judgeWindowsLink(target, area, asOther)).reason, SHARED_HOLDER);
  assert.equal((await judgeWindowsLink(target, target, asOther)).reason, null);
  // A link that is gone is refused, not followed.
  const gone = await judgeWindowsLink(path.join(area, 'absent'), area);
  assert.deepEqual([gone.reason, gone.owner, gone.holderOwner], [OTHER_OWNER, null, user]);
});

test('a reader that cannot run refuses the link', { skip: windows }, async () => {
  const area = os.tmpdir();
  const absent = await judgeWindowsLink(area, area, { environment: { ...without('SystemRoot', 'windir'), SystemRoot: path.join(area, 'sb-no-such-system') } });
  assert.equal(absent.reason, OTHER_OWNER);
  assert.match(absent.detail, /owner read (did not start|failed)/);
  const slow = await judgeWindowsLink(area, area, { timeout: 1 });
  assert.deepEqual([slow.reason, slow.detail], [OTHER_OWNER, 'owner read timed out']);
});
