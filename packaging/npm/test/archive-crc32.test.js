'use strict';
// ZIP content CRC-32: zlib's native routine (Node 20.15+/22.2+) and the table
// fallback give the same value however the content is split into chunks, and
// a Node without zlib.crc32 still accepts and refuses the same archives.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { randomBytes, randomInt } = require('node:crypto');
const { zipEntries, tableCrc32 } = require('../lib/archive');
const { zip } = require('./fixtures');

// Bitwise reference, independent of both implementations.
function reference(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
// Every one-cut split of a short buffer; stream-sized and random cuts of a longer one.
function splits(bytes) {
  const cuts = bytes.length <= 64 ? Array.from({ length: bytes.length + 1 }, (_, at) => [at])
    : [[1], [bytes.length - 1], [16384], [65535], [65536], [65537], [16384, 32768, 49152, 65536],
      ...Array.from({ length: 8 }, () => [randomInt(bytes.length), randomInt(bytes.length), randomInt(bytes.length)])];
  return cuts.map(cut => {
    const edges = [0, ...cut.filter(at => at <= bytes.length).sort((a, b) => a - b), bytes.length];
    return edges.slice(1).map((end, index) => bytes.subarray(edges[index], end));
  });
}

test('the table CRC-32 and zlib.crc32 agree on whole and chunked content', t => {
  assert.equal(tableCrc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(tableCrc32(Buffer.alloc(0)), 0);
  const native = typeof zlib.crc32 === 'function' ? zlib.crc32 : null;
  if (!native) t.diagnostic('this Node has no zlib.crc32; only the table fallback is compared with the reference');
  for (const size of [0, 1, 2, 3, 4, 7, 8, 9, 63, 64, 255, 256, 65535, 65536, 65537, 200000]) {
    const bytes = randomBytes(size), expected = reference(bytes);
    assert.equal(tableCrc32(bytes), expected, `table, size ${size}`);
    if (native) assert.equal(native(bytes), expected, `native, size ${size}`);
    for (const chunks of splits(bytes)) {
      const label = `size ${size}, chunks ${chunks.map(chunk => chunk.length).join('+')}`;
      assert.equal(chunks.reduce((crc, chunk) => tableCrc32(chunk, crc), 0), expected, `table, ${label}`);
      if (!native) continue;
      assert.equal(chunks.reduce((crc, chunk) => native(chunk, crc), 0), expected, `native, ${label}`);
      // The running value means the same to both: either may continue the other's.
      assert.equal(chunks.reduce((crc, chunk, index) => (index % 2 ? native : tableCrc32)(chunk, crc), 0), expected, `mixed, ${label}`);
    }
  }
});

test('ZIP content is accepted and refused alike with and without zlib.crc32', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-crc-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const content = randomBytes(150000);
  const good = zip([{ name: 'top/stored.bin', data: content, method: 0 }, { name: 'top/deflated.txt', data: 'deflated '.repeat(30000) }]);
  // One changed byte of stored content; the archive's recorded CRC-32 values are untouched.
  const bad = Buffer.from(good); bad[30 + 'top/stored.bin'.length + 70000] ^= 1;
  await fs.writeFile(path.join(directory, 'good.zip'), good); await fs.writeFile(path.join(directory, 'bad.zip'), bad);
  // A second instance of the parser, loaded as a Node without zlib.crc32 loads it.
  const id = require.resolve('../lib/archive'), loaded = require.cache[id], native = zlib.crc32;
  let fallback;
  delete require.cache[id]; zlib.crc32 = undefined;
  try { fallback = require('../lib/archive'); } finally { zlib.crc32 = native; require.cache[id] = loaded; }
  assert.notEqual(fallback.zipEntries, zipEntries);
  for (const parse of [zipEntries, fallback.zipEntries]) {
    assert.deepEqual(await parse(path.join(directory, 'good.zip')), [
      { name: 'top/stored.bin', kind: 'file', size: content.length }, { name: 'top/deflated.txt', kind: 'file', size: 270000 }]);
    await assert.rejects(parse(path.join(directory, 'bad.zip')), { message: 'ZIP content size/CRC mismatch' });
  }
});
