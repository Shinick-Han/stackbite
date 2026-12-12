'use strict';
// hashFileSync is hashFile for the payload walk: the same digests and refusals,
// read synchronously from one descriptor into one reused buffer. A cached
// payload is still hashed in full, so same-size damage is refused as before.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const nodeFs = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomBytes } = require('node:crypto');

// Track descriptors and reads, and allow a change right after the size is measured, before common binds the calls.
const { openSync, closeSync, fstatSync, readSync } = nodeFs;
const descriptors = new Set();
let afterMeasure = null, reads = 0;
nodeFs.openSync = (...args) => { const descriptor = openSync(...args); descriptors.add(descriptor); return descriptor; };
nodeFs.closeSync = descriptor => { descriptors.delete(descriptor); return closeSync(descriptor); };
nodeFs.fstatSync = (...args) => { const info = fstatSync(...args); if (afterMeasure) afterMeasure(); return info; };
nodeFs.readSync = (...args) => { reads++; return readSync(...args); };
const { hashFile, hashFileSync } = require('../lib/common');
const { releaseSpec, validatePayload } = require('./fixtures').bootstrap;
const { fixture } = require('./fixtures');

const BUFFER = 1024 * 1024; // hashFileSync's read buffer
const LIMIT = { message: 'Release file exceeds its size limit' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function owned(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-npm-hash-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('hashFileSync returns the hashFile digest at every read-buffer boundary', async t => {
  const area = await owned(t);
  // The one-byte file after the largest shows that reused buffer contents never reach a digest.
  for (const [index, size] of [0, 1, BUFFER - 1, BUFFER, BUFFER + 1, 3 * BUFFER + 17, 1].entries()) {
    const file = path.join(area, `member-${index}`), bytes = randomBytes(size);
    await fs.writeFile(file, bytes);
    assert.equal(hashFileSync(file), sha256(bytes), `size ${size}`);
    assert.equal(await hashFile(file), sha256(bytes), `size ${size}`);
    assert.equal(descriptors.size, 0);
  }
});

test('hashFileSync bounds the measured size and the bytes actually read, and closes its descriptor', async t => {
  const area = await owned(t), file = path.join(area, 'member');
  await fs.writeFile(file, 'eight by');
  assert.equal(hashFileSync(file, 8), sha256('eight by'));
  // An oversized file is refused by its measured size, before any byte is read.
  await fs.writeFile(file, 'nine byte');
  reads = 0;
  assert.throws(() => hashFileSync(file, 8), LIMIT);
  assert.equal(reads, 0);
  await assert.rejects(hashFile(file, 8), LIMIT);
  // A file that grows after its size was accepted is refused by the bytes read:
  // within the first buffer, and at the read after the last full buffer.
  for (const size of [8, 2 * BUFFER]) {
    const bytes = randomBytes(size);
    await fs.writeFile(file, bytes);
    assert.equal(hashFileSync(file, size), sha256(bytes));
    afterMeasure = () => { afterMeasure = null; nodeFs.appendFileSync(file, 'x'); };
    assert.throws(() => hashFileSync(file, size), LIMIT);
    assert.equal(afterMeasure, null);
    assert.equal((await fs.stat(file)).size, size + 1);
  }
  // Not a regular file, and a missing file: the refusals of hashFile.
  assert.throws(() => hashFileSync(area), LIMIT);
  await assert.rejects(hashFile(area), LIMIT);
  assert.throws(() => hashFileSync(path.join(area, 'missing')), { code: 'ENOENT', syscall: 'stat' });
  await assert.rejects(hashFile(path.join(area, 'missing')), { code: 'ENOENT', syscall: 'stat' });
  assert.equal(descriptors.size, 0);
});

// A cached image of a linux fixture whose bulk members span zero to several read buffers.
async function image(t) {
  const sizes = { 'bulk/empty.bin': 0, 'bulk/one.bin': 1, 'bulk/exact.bin': BUFFER, 'bulk/over.bin': BUFFER + 1, 'bulk/several.bin': 2 * BUFFER + 3 };
  const extra = Object.fromEntries(Object.entries(sizes).map(([name, size], index) => [name, Buffer.alloc(size, index + 1)]));
  const value = fixture('linux', {}, extra), home = path.join(await owned(t), 'image');
  for (const [name, bytes] of Object.entries(value.files)) {
    await fs.mkdir(path.dirname(path.join(home, name)), { recursive: true });
    await fs.writeFile(path.join(home, name), bytes, { mode: name === value.image ? 0o755 : 0o644 });
  }
  const spec = releaseSpec(value.manifest, 'linux', 'x64', { glibcVersionRuntime: '2.28' });
  return { home, spec, executable: path.join(await fs.realpath(home), value.image) };
}
// Flips one byte in place and restores the file's timestamps; returns the undo.
async function tamper(home, name, offset) {
  const file = path.join(home, ...name.split('/')), before = await fs.stat(file), original = await fs.readFile(file);
  const changed = Buffer.from(original); changed[offset] ^= 1;
  await fs.writeFile(file, changed);
  await fs.utimes(file, before.atime, before.mtime);
  const after = await fs.stat(file);
  assert.equal(after.size, before.size); assert.equal(after.mtime.getTime(), before.mtime.getTime());
  return async () => { await fs.writeFile(file, original); await fs.utimes(file, before.atime, before.mtime); };
}

test('same-size tampering with restored timestamps is refused in any read buffer of a member', async t => {
  const { home, spec, executable } = await image(t);
  assert.equal(await validatePayload(home, spec), executable);
  for (const [name, offset] of [['bulk/one.bin', 0], ['bulk/exact.bin', BUFFER - 1], ['bulk/over.bin', BUFFER],
    ['bulk/several.bin', 0], ['bulk/several.bin', BUFFER + 5], ['bulk/several.bin', 2 * BUFFER + 2]]) {
    const undo = await tamper(home, name, offset);
    await assert.rejects(validatePayload(home, spec), { message: `Release file SHA-256 mismatch: ${name}` }, `${name}@${offset}`);
    await undo();
  }
  assert.equal(await validatePayload(home, spec), executable);
  assert.equal(descriptors.size, 0);
});

test('several damaged members report the first one in walk order', async t => {
  const { home, spec } = await image(t);
  const order = (await fs.readdir(path.join(home, 'bulk'))).map(name => `bulk/${name}`);
  const damaged = ['bulk/one.bin', 'bulk/several.bin', 'bulk/exact.bin'];
  for (const name of damaged) await tamper(home, name, 0);
  await assert.rejects(validatePayload(home, spec), { message: `Release file SHA-256 mismatch: ${order.find(name => damaged.includes(name))}` });
  assert.equal(descriptors.size, 0);
});
