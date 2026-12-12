'use strict';
// U09: a cleanup failure is debt, never the outcome. The primary
// download/verify/publish error stays the thrown error, and only a stage this
// invocation created (same path, name and identity) is ever removed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { releaseSpec, ensureBinary: prepareBinary } = require('./fixtures').bootstrap;
const { createStage, removeStage, stageOwned, settleCleanup, debtReporter } = require('../lib/stage-cleanup');
const { fixture, publishFixture } = require('./fixtures');

async function owned(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-u09-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
function capture() {
  const lines = [];
  return { stderr: { write(text) { lines.push(text); return true; } }, text: () => lines.join('') };
}
const isStage = target => path.dirname(String(target)) === path.resolve(os.tmpdir())
  && /^stackbite-npm-[A-Za-z0-9]{6}$/.test(path.basename(String(target)));
// Fail removal of bootstrap stages only, as a locked or read-only stage does.
function failStageRemoval(t, code = 'EBUSY') {
  const original = fs.rm, refused = [];
  fs.rm = async (target, ...rest) => {
    if (!isStage(target)) return original.call(fs, target, ...rest);
    refused.push(String(target));
    throw Object.assign(new Error('SECONDARY_CLEANUP_FAILURE'), { code });
  };
  const restore = () => { fs.rm = original; };
  t.after(restore);
  return { refused, restore };
}
function setup(area) {
  const value = fixture('linux'), spec = releaseSpec(value.manifest, 'linux', 'x64', { glibcVersionRuntime: '2.28' });
  const cache = path.join(area, 'cache');
  return { value, spec, options: { cache, runtime: cache, publishImpl: publishFixture } };
}

test('a failed stage removal never replaces the primary download error', async t => {
  const area = await owned(t), { spec, options } = setup(area), out = capture();
  const injected = failStageRemoval(t);
  const primary = new Error('PRIMARY_DOWNLOAD_FAILURE', { cause: new Error('socket closed') });
  let thrown;
  await assert.rejects(prepareBinary(spec, { ...options, stderr: out.stderr, progress() {},
    downloadImpl: async () => { throw primary; } }), error => { thrown = error; return true; });
  assert.equal(thrown, primary);
  assert.equal(thrown.message, 'PRIMARY_DOWNLOAD_FAILURE');
  assert.equal(thrown.cause.message, 'socket closed');
  assert.equal(thrown.cleanupDebt.length, 1);
  const [debt] = thrown.cleanupDebt;
  assert.deepEqual({ kind: debt.kind, code: debt.code, message: debt.message },
    { kind: 'staging', code: 'EBUSY', message: 'SECONDARY_CLEANUP_FAILURE' });
  assert.deepEqual(injected.refused, [debt.path]);
  assert.match(out.text(), /^Stackbite: staging cleanup did not finish \(EBUSY\); left in place: /);
  assert.ok(out.text().includes(debt.path));
  assert.match(out.text(), /separate from the error reported below/);
  // The stage is still this invocation's: once the fault clears it is removed.
  assert.equal(stageOwned(debt.path), true);
  assert.equal((await fs.lstat(debt.path)).isDirectory(), true);
  injected.restore();
  await removeStage(debt.path);
  await assert.rejects(fs.lstat(debt.path), { code: 'ENOENT' });
  assert.equal(stageOwned(debt.path), false);
});

test('a failed stage removal never replaces a verification or publication error', async t => {
  const area = await owned(t), { value, spec, options } = setup(area);
  const injected = failStageRemoval(t, 'EPERM');
  const stages = [];
  for (const [name, change, pattern] of [
    ['verify', { downloadImpl: async (_, target) => fs.writeFile(target, Buffer.alloc(value.bytes.length)) }, /SHA-256 or size mismatch/],
    ['publish', { downloadImpl: async (_, target) => fs.writeFile(target, value.bytes),
      publishImpl: async () => { throw new Error('PRIMARY_PUBLISH_REFUSED'); } }, /PRIMARY_PUBLISH_REFUSED/]]) {
    const out = capture();
    let thrown;
    await assert.rejects(prepareBinary(spec, { ...options, ...change, stderr: out.stderr, progress() {} }),
      error => { thrown = error; return true; }, name);
    assert.match(thrown.message, pattern, name);
    assert.equal(thrown.cleanupDebt[0].code, 'EPERM', name);
    assert.match(out.text(), /staging cleanup did not finish \(EPERM\)/, name);
    stages.push(thrown.cleanupDebt[0].path);
  }
  injected.restore();
  for (const stage of stages) { await removeStage(stage); await assert.rejects(fs.lstat(stage), { code: 'ENOENT' }); }
});

test('a published and validated runtime is not failed by a stage that cannot be removed', async t => {
  const area = await owned(t), { value, spec, options } = setup(area), out = capture();
  const injected = failStageRemoval(t);
  const debts = [];
  const installed = await prepareBinary(spec, { ...options, stderr: out.stderr, progress() {},
    cleanupReport(debt, failed) { debts.push([debt, failed]); debtReporter(out.stderr)(debt, failed); },
    downloadImpl: async (_, target) => fs.writeFile(target, value.bytes) });
  assert.equal(path.dirname(installed.home), options.cache);
  assert.equal((await fs.lstat(installed.executable)).isFile(), true);
  assert.equal(debts.length, 1);
  assert.equal(debts[0][1], false);
  assert.match(out.text(), /the runtime itself is installed; that leftover can be deleted/);
  injected.restore();
  await removeStage(debts[0][0].path);
  await assert.rejects(fs.lstat(debts[0][0].path), { code: 'ENOENT' });
});

test('only the stage this invocation created is removed', async t => {
  // Same directory and name pattern, but never created by createStage.
  const foreign = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-npm-'));
  t.after(() => fs.rmdir(foreign).catch(() => {}));
  await assert.rejects(removeStage(foreign), { code: 'STACKBITE_STAGE_NOT_OWNED', message: 'Unsafe staging cleanup path' });
  assert.equal((await fs.lstat(foreign)).isDirectory(), true);
  await assert.rejects(removeStage(path.join(os.tmpdir(), 'elsewhere', 'stackbite-npm-abcdef')), { code: 'STACKBITE_STAGE_NOT_OWNED' });

  // A directory that replaced the owned one at the same path is not the owned object.
  const stage = await createStage(), moved = stage + '.moved';
  t.after(async () => {
    await fs.unlink(path.join(stage, 'not-ours.txt')).catch(() => {});
    await fs.rmdir(stage).catch(() => {});
    await fs.rmdir(moved).catch(() => {});
  });
  await fs.rename(stage, moved);
  await fs.mkdir(stage);
  await fs.writeFile(path.join(stage, 'not-ours.txt'), 'kept');
  await assert.rejects(removeStage(stage), { code: 'STACKBITE_STAGE_NOT_OWNED', message: /changed after it was created/ });
  assert.equal(await fs.readFile(path.join(stage, 'not-ours.txt'), 'utf8'), 'kept');

  // An owned stage that is already gone settles without an error.
  const gone = await createStage();
  await fs.rmdir(gone);
  await removeStage(gone);
  assert.equal(stageOwned(gone), false);
});

test('an unsettled installation preparation never replaces the primary error', async t => {
  const area = await owned(t), { value, spec } = setup(area), out = capture();
  const home = path.join(area, 'home');
  await fs.mkdir(home);
  const environment = { HOME: home, USERPROFILE: home };
  // settlePreparation asks the registration source; this one cannot answer.
  const registrationSource = { packageRoot: null, async validate() {}, async close() {},
    async absent() { throw Object.assign(new Error('SECONDARY_PREPARATION_FAILURE'), { code: 'EIO' }); } };
  const common = { cache: path.join(area, 'cache'), environment, registrationSource, publishImpl: publishFixture,
    stderr: out.stderr, progress() {} };
  let thrown;
  await assert.rejects(prepareBinary(spec, { ...common, downloadImpl: async () => { throw new Error('PRIMARY_DOWNLOAD_FAILURE'); } }),
    error => { thrown = error; return true; });
  assert.equal(thrown.message, 'PRIMARY_DOWNLOAD_FAILURE');
  assert.deepEqual(thrown.cleanupDebt.map(debt => [debt.kind, debt.code, debt.message]),
    [['installation preparation', 'EIO', 'SECONDARY_PREPARATION_FAILURE']]);
  assert.equal(path.basename(thrown.cleanupDebt[0].path), 'update.lock');
  assert.match(out.text(), /installation preparation cleanup did not finish \(EIO\); left in place: /);
  // Without a primary failure the preparation refusal still stands, as before.
  const second = path.join(area, 'second');
  await fs.mkdir(second);
  await assert.rejects(prepareBinary(spec, { ...common, cache: path.join(area, 'cache-second'),
    environment: { HOME: second, USERPROFILE: second }, downloadImpl: async (_, target) => fs.writeFile(target, value.bytes) }),
    /SECONDARY_PREPARATION_FAILURE/);
});

test('settleCleanup keeps any primary outcome and reports each debt', async () => {
  const reports = [];
  const report = (debt, failed) => reports.push([debt.kind, debt.path, debt.code, failed]);
  const boom = () => { throw Object.assign(new Error('cleanup'), { code: 'EACCES' }); };
  const error = new Error('primary');
  await settleCleanup({ failed: true, error }, boom, { kind: 'staging', path: 'a' }, report);
  await settleCleanup({ failed: true, error }, boom, { kind: 'installation preparation', path: 'b', required: true }, report);
  assert.deepEqual(error.cleanupDebt.map(debt => debt.path), ['a', 'b']);
  assert.equal(Object.keys(error).includes('cleanupDebt'), false);
  // A primary failure that is not an object, and a reporter that throws, change nothing.
  await settleCleanup({ failed: true, error: 'text' }, boom, { kind: 'staging', path: 'c' }, () => { throw new Error('reporter'); });
  await settleCleanup({ failed: true, error: Object.freeze(new Error('frozen')) }, boom, { kind: 'staging', path: 'd' }, report);
  // After success: optional cleanup is debt only, required cleanup still throws.
  await settleCleanup({ failed: false }, boom, { kind: 'staging', path: 'e' }, report);
  await assert.rejects(settleCleanup({ failed: false }, boom, { kind: 'installation preparation', path: 'f', required: true }, report), /cleanup/);
  await settleCleanup({ failed: false }, async () => {}, { kind: 'staging', path: 'g' }, report);
  assert.deepEqual(reports, [['staging', 'a', 'EACCES', true], ['installation preparation', 'b', 'EACCES', true],
    ['staging', 'd', 'EACCES', true], ['staging', 'e', 'EACCES', false], ['installation preparation', 'f', 'EACCES', false]]);
});
