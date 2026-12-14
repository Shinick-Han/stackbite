'use strict';
const https = require('node:https');
const { createWriteStream } = require('node:fs');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { LIMITS, fail, hashFile } = require('./common');

function secureURL(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
      || !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname)) {
    fail('Release redirect is not an approved HTTPS origin');
  }
  return url;
}
function redirectTarget(response, redirects, current) {
  const location = response.headers.location;
  response.destroy();
  if (redirects === 5 || typeof location !== 'string' || location.length > 4096) fail('Invalid release redirect');
  return secureURL(new URL(location, current).href);
}
function acceptResponse(response, spec) {
  if (response.statusCode !== 200 || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
    response.destroy(); fail('Release download was not available');
  }
  const length = response.headers['content-length'];
  if (length !== undefined && String(spec.size) !== length) { response.destroy(); fail('Release download size mismatch'); }
}
async function download(spec, destination, { request = https.get, timeout = LIMITS.timeout, retries = 2, retryDelayMs = 200 } = {}) {
  if (!Number.isSafeInteger(spec.size) || spec.size <= 0 || spec.size > LIMITS.download) fail('Invalid pinned download size');
  const initial = secureURL(spec.url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      let current = initial, response;
      for (let redirects = 0; redirects <= 5; redirects++) {
        response = await new Promise((resolve, reject) => {
          const req = request(current, { signal: controller.signal, headers: {
            'User-Agent': 'Stackbite-npm-bootstrap', 'Accept-Encoding': 'identity', Accept: 'application/octet-stream'
          } }, resolve);
          req.once('error', () => reject(new Error('Release download failed or timed out')));
        });
        if (![301, 302, 303, 307, 308].includes(response.statusCode)) break;
        current = redirectTarget(response, redirects, current);
      }
      if (attempt < retries && [429, 502, 503, 504].includes(response.statusCode)) {
        response.destroy();
        controller.signal.throwIfAborted();
        if (retryDelayMs > 0) await delay(retryDelayMs, undefined, { signal: controller.signal });
        continue;
      }
      acceptResponse(response, spec);
      let size = 0;
      const bounded = new Transform({ transform(chunk, encoding, callback) {
        size += chunk.length;
        callback(size > spec.size ? new Error('Release download exceeds pinned size') : null, chunk);
      } });
      await pipeline(response, bounded, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
      if (size !== spec.size || await hashFile(destination, LIMITS.download) !== spec.sha256) fail('Release SHA-256 or size mismatch');
      return;
    }
  } catch (error) {
    if (error.code === 'ECONNRESET') {
      const interrupted = new Error('Release download was interrupted before completion (connection reset).', { cause: error });
      interrupted.code = 'STACKBITE_DOWNLOAD_INTERRUPTED';
      throw interrupted;
    }
    throw error;
  } finally { clearTimeout(timer); }
}
module.exports = { download, secureURL };
