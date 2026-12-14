'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { area } = require('./fixtures');
const { registration, explicitApply, judgeWindowsLink, OTHER_OWNER, followLayoutLink, processesDone } =
  require('../lib/uninstall-registration');

test('registration excludes nested npx caches, sibling packages and local lib prefixes', async t => {
  const root = await fs.realpath((await area(t, 'stackbite-prefix-')).directory);
  for (const marker of ['_npx', '.git', 'package.json']) {
    const prefix = path.join(root, marker, 'nested');
    const pkg = path.join(prefix, 'lib', 'node_modules', 'stackbite');
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), '{"name":"stackbite"}');
    if (marker !== '_npx') {
      assert.equal(await registration(pkg, 'darwin'), prefix);
      await fs.writeFile(path.join(prefix, marker), marker === '.git' ? 'gitdir: elsewhere' : '{}');
    }
    assert.equal(await registration(pkg, 'darwin'), null, marker);
    assert.equal(await registration(path.join(path.dirname(pkg), 'stackbite-other'), 'darwin'), null);
  }
});

test('explicitApply checks incompatible modes even with confirmation flags', () => {
  for (const flags of [['--keep-data', '--all'], ['--all', '--resume'], ['--resume', '--keep-data'], ['--unknown']]) {
    assert.equal(explicitApply(['delete', '--yes', ...flags, '--apply']), false, flags.join(' '));
  }
  assert.equal(explicitApply(['setup', '--apply', '--yes']), false);
  for (const mode of ['--resume', '--all', '--keep-data']) {
    assert.equal(explicitApply(['uninstall', '--yes', mode, '--apply']), true, mode);
  }
});

function ownerReader(t) {
  return t.mock.method(require('node:child_process'), 'spawn', () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdout.once('end', () => child.emit('close', 0));
    child.stdout.end('S-1-5-18\nS-1-5-18\nS-1-5-18\n');
    return child;
  });
}

test('judgeWindowsLink rejects unsafe fields before spawning and finds lowercase systemroot', async t => {
  const spawn = ownerReader(t);
  const options = { environment: { systemroot: 'C:\\Custom' } };
  const link = 'C:\\holder\\link', holder = 'C:\\holder';
  for (const invalid of ['', ...['\0', '\r', '\n', '|'].map(char => link + char + 'extra')]) {
    for (const [a, b] of [[invalid, holder], [link, invalid]]) {
      assert.deepEqual(await judgeWindowsLink(a, b, options), {
        owner: null, holderOwner: null, reason: OTHER_OWNER, detail: 'owner read needs absolute Windows paths'
      });
    }
  }
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal((await judgeWindowsLink(link, holder, options)).reason, null);
  assert.equal(spawn.mock.calls[0].arguments[0], 'C:\\Custom\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
});

test('followLayoutLink keeps a missing tail at 40 links and refuses a 41st link or a self-loop', async t => {
  const root = await fs.realpath((await area(t, 'stackbite-link-depth-')).directory);
  if (process.platform === 'win32') ownerReader(t);
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  const back = path.join(root, 'back'), loop = path.join(root, 'loop');
  await fs.symlink(root, back, type);
  await fs.symlink(loop, loop, type);
  const limit = path.join(root, ...Array(40).fill('back'));
  assert.deepEqual(await followLayoutLink(path.join(limit, 'missing', 'leaf')),
    { resolved: path.join(root, 'missing', 'leaf'), links: 40 });
  for (const [given, link] of [[path.join(limit, 'back'), back], [loop, loop]]) {
    await assert.rejects(followLayoutLink(given), {
      code: 'STACKBITE_LINK_REFUSED', link, reason: 'more than 40 links on the path'
    });
  }
});

test('processesDone checks every member and every field of a released waiver', () => {
  const entry = { bytes: 'x', sha256: 'b'.repeat(64), waived: ['unreadable'], report: {}, signalled: false };
  const released = members => processesDone({ processes_released: true, waived_recovery_members: members });
  assert.equal(released({ empty: [], first: [entry], second: [entry, entry] }), true);
  assert.equal(processesDone({ processes_settled: true, waived_recovery_members: null }), true);
  for (const members of [null, {}, 'invalid', { first: [], second: [] }, { first: [entry], second: null }]) {
    assert.equal(released(members), false);
  }
  for (const field of Object.keys(entry)) {
    const partial = { ...entry };
    delete partial[field];
    assert.equal(released({ first: [entry], second: [partial] }), false, field);
  }
  for (const invalid of [null, [], { ...entry, waived: ['reason', 0] }, { ...entry, waived: 'reason' },
    { ...entry, report: [] }, { ...entry, signalled: 0 }, { ...entry, sha256: 'z'.repeat(64) }]) {
    assert.equal(released({ first: [entry, invalid] }), false, JSON.stringify(invalid));
  }
});
