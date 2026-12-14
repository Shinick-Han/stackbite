'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { SCHEMA, select, keep, holds, stamp, claim } = require('../lib/payload-proof');

const values = ['a'.repeat(64), 'b'.repeat(64)];
if (!isMainThread) {
  const { proof, root, file, value } = workerData;
  parentPort.on('message', () => {
    for (let i = 0; i < 10; i++) {
      keep(proof, root, value);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(record.schema, SCHEMA);
      assert.ok(values.includes(record.claim));
      assert.equal(holds(proof, root, 'c'.repeat(64)), false);
    }
    parentPort.postMessage('done');
  });
  return;
}

function area(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-proof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.stackbite-update', 'package-proof'), { recursive: true, mode: 0o700 });
  const proof = select({}, root);
  keep(proof, root, values[0]);
  const [name] = fs.readdirSync(proof.store);
  return { proof, root, file: path.join(proof.store, name) };
}

test('holds accepts a 4096-byte proof and rejects the same JSON at 4097 bytes', t => {
  const { proof, root, file } = area(t);
  const record = fs.readFileSync(file, 'utf8').padEnd(4096);
  fs.writeFileSync(file, record);
  assert.equal(holds(proof, root, values[0]), true);
  fs.appendFileSync(file, ' ');
  assert.equal(holds(proof, root, values[0]), false);
});

test('concurrent proof writers publish complete JSON and leave only the matching claim', async t => {
  const { proof, root, file } = area(t);
  fs.unlinkSync(file);
  const writers = values.map(value => new Worker(__filename, { workerData: { proof, root, file, value } }));
  try {
    for (let round = 0; round < 10; round++) {
      await Promise.all(writers.map(writer => {
        const done = once(writer, 'message');
        writer.postMessage(round);
        return done;
      }));
      // Compare the two reads only while both writers are idle.
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(values.includes(record.claim));
      for (const value of values) assert.equal(holds(proof, root, value), record.claim === value);
    }
  } finally {
    await Promise.all(writers.map(writer => writer.terminate()));
  }
  assert.deepEqual(fs.readdirSync(proof.store), [path.basename(file)]);
});

test('keep removes its temporary proof when a directory blocks the final rename', t => {
  const { proof, root, file } = area(t);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  const rename = t.mock.method(fs, 'renameSync');
  keep(proof, root, values[1]);
  assert.ok(rename.mock.calls[0].error);
  assert.deepEqual(fs.readdirSync(proof.store), [path.basename(file)]);
});

test('recomputing the proof after a rapid member size and mtime change misses the old claim', t => {
  const { proof, root } = area(t);
  const member = path.join(root, 'member');
  const spec = { key: 'test', version: '1', commit: 'test', manifestSha256: values[0], metadataSha256: values[1] };
  fs.writeFileSync(member, 'x');
  const before = stamp('member', member);
  const original = claim(root, spec, [before]);
  keep(proof, root, original);
  assert.equal(holds(proof, root, original), true);
  fs.appendFileSync(member, 'y');
  fs.utimesSync(member, 1_000_000_000, 1_000_000_000);
  const after = stamp('member', member);
  assert.notEqual(after[3], before[3]);
  assert.notEqual(after[4], before[4]);
  const updated = claim(root, spec, [after]);
  assert.notEqual(updated, original);
  assert.equal(holds(proof, root, updated), false);
});
