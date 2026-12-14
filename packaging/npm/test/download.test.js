'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { download, secureURL } = require('../lib/download');
const { digest } = require('./fixtures');

function transport(responses, calls = []) {
  return (url, options, callback) => {
    calls.push({ url: url.href, options });
    const req = new EventEmitter();
    const fixture = responses.shift();
    const response = fixture.neverEnd ? new Readable({ read() {} }) : Readable.from(fixture.chunks || []);
    response.statusCode = fixture.status || 200;
    response.headers = fixture.headers || {};
    options.signal.addEventListener('abort', () => {
      response.destroy(new Error('owned timeout fixture'));
      req.emit('error', new Error('owned timeout fixture'));
    }, { once: true });
    queueMicrotask(() => callback(response));
    return req;
  };
}
async function owned(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-download-owned-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
const body = Buffer.from('fixed download fixture bytes');
const spec = { url: 'https://github.com/Shinick-Han/stackbite/releases/download/v0.5.10/fixture.zip',
  size: body.length, sha256: digest(body) };

test('HTTPS download follows approved CDN redirects and verifies exact size/SHA-256', async t => {
  const root = await owned(t), destination = path.join(root, 'archive'), calls = [];
  await download(spec, destination, { request: transport([
    { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/owned?signature=fixture' } },
    { chunks: [body.subarray(0, 5), body.subarray(5)], headers: { 'content-length': String(body.length) } }
  ], calls) });
  assert.deepEqual(await fs.readFile(destination), body);
  assert.equal(calls.length, 2); assert.equal(calls[0].url, spec.url);
  for (const call of calls) assert.equal(call.options.headers.Authorization, undefined);
});
test('downloads reject digest/size mismatch, excess bytes, unexpected encoding and HTTP errors', async t => {
  const root = await owned(t);
  const cases = [
    { selected: { ...spec, sha256: '0'.repeat(64) }, response: { chunks: [body] } },
    { selected: spec, response: { chunks: [body.subarray(0, 3)] } },
    { selected: spec, response: { chunks: [Buffer.concat([body, Buffer.from('extra')])] } },
    { selected: spec, response: { chunks: [body], headers: { 'content-length': '1' } } },
    { selected: spec, response: { chunks: [body], headers: { 'content-encoding': 'gzip' } } },
    { selected: spec, response: { status: 404 } }
  ];
  for (let index = 0; index < cases.length; index++) {
    const entry = cases[index];
    await assert.rejects(download(entry.selected, path.join(root, 'archive-' + index), { request: transport([entry.response]) }), /SHA-256|size|available/);
  }
});
test('redirects reject insecure or unapproved origins, credentials, ports and endless chains', async t => {
  const root = await owned(t);
  for (const location of ['http://github.com/owned', 'https://attacker.invalid/owned', 'https://user:secret@github.com/owned', 'https://github.com:444/owned']) {
    assert.throws(() => secureURL(location), /HTTPS origin/);
    await assert.rejects(download(spec, path.join(root, 'archive'), { request: transport([{ status: 302, headers: { location } }]) }), /HTTPS origin/);
  }
  const redirects = Array.from({ length: 6 }, () => ({ status: 302, headers: { location: 'https://github.com/owned' } }));
  await assert.rejects(download(spec, path.join(root, 'loop'), { request: transport(redirects) }), /redirect/);
});
test('an unending response is aborted within the fixed download deadline', async t => {
  const root = await owned(t), start = Date.now();
  await assert.rejects(download(spec, path.join(root, 'timeout'), { request: transport([{ neverEnd: true }]), timeout: 30 }), /abort|timeout/i);
  assert.ok(Date.now() - start < 2000);
});

test('an interrupted HTTP body identifies the download stage and preserves its cause without retry', async t => {
  const http = require('node:http');
  const root = await owned(t);
  let serving, requests = 0;
  const server = http.createServer((_request, response) => {
    serving = response;
    response.writeHead(200, { 'content-length': body.length });
    response.write(body.subarray(0, 3));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const request = (_approvedURL, options, callback) => {
    requests++;
    return http.get({ host: '127.0.0.1', port: server.address().port, path: '/', signal: options.signal }, response => {
      callback(response);
      setImmediate(() => serving.destroy());
    });
  };
  await assert.rejects(download(spec, path.join(root, 'interrupted'), { request }), error => {
    assert.equal(error.code, 'STACKBITE_DOWNLOAD_INTERRUPTED');
    assert.equal(error.cause.code, 'ECONNRESET');
    assert.match(error.message, /Release download was interrupted before completion/);
    return true;
  });
  assert.equal(requests, 1);
});

const activeTimers = () => process.getActiveResourcesInfo().filter(type => type === 'Timeout').length;

test('invalid initial URL leaves no download deadline running', async t => {
  const destination = path.join(await owned(t), 'invalid');
  const before = activeTimers();
  await assert.rejects(download({ ...spec, url: 'http://github.com/archive' }, destination, { timeout: 1000 }), /HTTPS origin/);
  assert.equal(activeTimers(), before);
});

for (const statuses of [[503], [429, 502], [504]]) {
  test('download verifies the pinned archive after ' + statuses.join(', '), async t => {
    const destination = path.join(await owned(t), 'archive'), calls = [];
    const responses = [...statuses.map(status => ({ status })), { chunks: [body] }];
    await download(spec, destination, { request: transport(responses, calls), retryDelayMs: 0 });
    assert.equal(calls.length, statuses.length + 1);
    assert.ok(calls.every(call => call.options.signal === calls[0].options.signal));
    assert.equal(digest(await fs.readFile(destination)), spec.sha256);
  });
}

test('only transient statuses retry and exhausted requests never open the destination', async t => {
  const destination = path.join(await owned(t), 'archive');
  for (const [status, attempts, retries] of [[502, 3], [503, 1, 0], [403, 1], [404, 1], [500, 1]]) {
    const calls = [], responses = [];
    const send = transport(Array(attempts).fill({ status }), calls);
    const request = (url, options, callback) => send(url, options, response => {
      responses.push(response);
      callback(response);
    });
    await assert.rejects(download(spec, destination, { request, retries, retryDelayMs: 0 }), /Release download was not available/);
    assert.equal(calls.length, attempts, String(status));
    assert.ok(responses.every(response => response.destroyed));
    await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
  }
});

test('a transient CDN error restarts at the pinned URL with a fresh redirect budget', async t => {
  const destination = path.join(await owned(t), 'archive'), calls = [];
  const location = 'https://release-assets.githubusercontent.com/owned?signature=fixture';
  const redirect = { status: 302, headers: { location } };
  const request = transport([redirect, { status: 503 }, ...Array(5).fill(redirect), { chunks: [body] }], calls);
  await download(spec, destination, { request, retryDelayMs: 0 });
  assert.deepEqual(calls.map(call => call.url), [spec.url, location, spec.url, ...Array(5).fill(location)]);
  assert.equal(digest(await fs.readFile(destination)), spec.sha256);
});

test('the shared deadline cancels the retry delay and leaves no timer or file', async t => {
  const destination = path.join(await owned(t), 'archive'), calls = [];
  const request = transport([{ status: 429 }, { chunks: [body] }], calls);
  const before = activeTimers();
  await assert.rejects(download(spec, destination, { request, timeout: 30, retryDelayMs: 3000 }), { name: 'AbortError' });
  assert.equal(activeTimers(), before);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.signal.aborted, true);
  await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
});
