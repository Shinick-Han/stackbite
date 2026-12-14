'use strict';
const fs = require('node:fs/promises');
const { readdirSync, lstatSync, realpathSync } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { LIMITS, fail, memberPath, inside, hashFileSync, readSmall, exists } = require('../common');
const payloadProof = require('../payload-proof');

async function payloadRoot(directory) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) fail('Cached release root is not a regular directory');
  return fs.realpath(directory);
}
async function pinnedDocuments(root, spec) {
  const manifestPath = path.join(root, 'SHA256SUMS.json'), metadataPath = path.join(root, 'portable.json');
  const manifestBytes = await readSmall(manifestPath), metadataBytes = await readSmall(metadataPath, 16384);
  if (createHash('sha256').update(manifestBytes).digest('hex') !== spec.manifestSha256
      || createHash('sha256').update(metadataBytes).digest('hex') !== spec.metadataSha256) fail('Pinned release manifest or metadata SHA-256 mismatch');
  const hashes = JSON.parse(manifestBytes.toString('utf8'));
  const metadata = JSON.parse(metadataBytes.toString('utf8'));
  return { hashes, metadata };
}
function expectedMembers(hashes) {
  if (!hashes || Array.isArray(hashes) || typeof hashes !== 'object' || !Object.keys(hashes).length
      || Object.keys(hashes).length > LIMITS.members) fail('Invalid release file manifest');
  const expected = new Set();
  for (const [name, digest] of Object.entries(hashes)) {
    if (memberPath(name) !== name || !/^[a-f0-9]{64}$/.test(digest) || ['SHA256SUMS.json', 'SHA256SUMS'].includes(name)) fail('Invalid release manifest member');
    expected.add(name);
  }
  if (!expected.has('portable.json') || !expected.has('runtime/build-info.json')) fail('Required release metadata is missing');
  return expected;
}
function payloadFiles(root, expected, hashes, includePhone, { stamps = null, hash = true } = {}) {
  const actual = new Set();
  let total = 0, entries = 0, hashError = null;
  function checkHash(relative, resolved) {
    try {
      if (hashFileSync(resolved) !== hashes[relative]) fail(`Release file SHA-256 mismatch: ${relative}`);
    } catch (error) { hashError ??= error; }
  }
  function visit(directoryPath) {
    for (const name of readdirSync(directoryPath)) {
      if (!includePhone && directoryPath === root && name === 'phone') continue;
      if (++entries > LIMITS.members * 2) fail('Cached release has too many entries');
      const target = path.join(directoryPath, name), relative = path.relative(root, target).split(path.sep).join('/');
      memberPath(relative);
      const entry = lstatSync(target);
      if (entry.isDirectory()) { visit(target); continue; }
      if (!entry.isFile() && !entry.isSymbolicLink()) fail('Release contains a special file');
      const resolved = realpathSync.native(target);
      if (!inside(root, resolved)) fail('Release link escapes the cache root');
      if (!includePhone && path.relative(root, resolved).split(path.sep)[0] === 'phone') fail('Runtime link resolves into optional Phone payload');
      const resolvedInfo = lstatSync(resolved);
      if (!resolvedInfo.isFile() || resolvedInfo.size > LIMITS.member) fail('Release link does not resolve to a bounded regular file');
      total += resolvedInfo.size;
      if (total > LIMITS.expanded) fail('Cached release exceeds expansion limit');
      actual.add(relative);
      if (hash && expected.has(relative)) checkHash(relative, resolved);
      if (stamps) stamps.push(payloadProof.stamp(relative, resolved));
    }
  }
  visit(root);
  if (hashError) throw hashError;
  return actual;
}
async function checkMemberSet(root, spec, hashes, expected, actual) {
  expected.add('SHA256SUMS.json');
  if (spec.platform !== 'win32') {
    expected.add('SHA256SUMS');
    const text = await readSmall(path.join(root, 'SHA256SUMS'));
    if (text.toString('utf8') !== Object.entries(hashes).map(([name, digest]) => `${digest}  ${name}\n`).join('')) fail(`${spec.platform === 'linux' ? 'Linux' : 'macOS'} checksum text disagrees with pinned manifest`);
  }
  if (actual.size !== expected.size || [...actual].some(name => !expected.has(name))) fail('Release files disagree with pinned manifest');
}
async function checkProductIdentity(root, spec, metadata) {
  const build = JSON.parse((await readSmall(path.join(root, 'runtime', 'build-info.json'), 16384)).toString('utf8'));
  for (const value of [metadata, build]) {
    if (value.version !== spec.version || value.commit !== spec.commit || value.product !== 'Stackbite'
        || (value.command !== undefined && value.command !== 'stackbite')
        || ((spec.platform === 'darwin' || value.platform !== undefined) && value.platform !== spec.host)) fail('Release product/version/commit identity mismatch');
  }
}
async function nativeExecutable(root, spec, name = 'stackbite') {
  const executable = path.join(root, name + (spec.platform === 'win32' ? '.exe' : ''));
  const image = await fs.lstat(executable);
  if (!image.isFile() || image.isSymbolicLink()) fail('Native release executable is missing or a link');
  const file = await fs.open(executable, 'r');
  try {
    const header = Buffer.alloc(spec.platform === 'darwin' ? 16 : 4);
    if ((await file.read(header, 0, header.length, 0)).bytesRead !== header.length) fail('Invalid native executable identity');
    const valid = spec.platform === 'win32' ? header.subarray(0, 2).equals(Buffer.from('MZ'))
      : spec.platform === 'darwin' ? header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === (spec.key === 'darwin-x64' ? 0x01000007 : 0x0100000c) && header.readUInt32LE(12) === 2
      : header.equals(Buffer.from([0x7f, 69, 76, 70]));
    if (!valid) fail('Invalid native executable identity');
  } finally { await file.close(); }
  if (spec.platform !== 'win32' && process.platform !== 'win32' && !(image.mode & 0o111)) fail('Native release executable has no execute permission');
  return executable;
}
async function publicExecutable(root, spec, hashes) {
  const engine = await nativeExecutable(root, spec);
  const suffix = spec.platform === 'win32' ? '.exe' : '';
  const legacy = 'stackbite-launcher' + suffix, entryName = 'stackbite' + suffix;
  const pinned = Object.hasOwn(hashes, legacy);
  if (!pinned && await exists(path.join(root, legacy))) fail('Native entry is present without a release pin');
  const manifest = pinned || Object.hasOwn(hashes, 'manifest.json')
    ? JSON.parse((await readSmall(path.join(root, 'manifest.json'))).toString('utf8')) : null;
  const entry = manifest?.binaries?.['stackbite-launcher'], info = entry?.build_info;
  if (!pinned && entry === undefined) return engine;
  const name = pinned ? legacy : entryName, other = pinned ? entryName : legacy;
  const target = { 'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc', 'linux-x64': 'x86_64-unknown-linux-gnu', 'linux-arm64': 'aarch64-unknown-linux-gnu', 'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin' }[spec.key];
  if (!terminalBuildMatches(manifest, spec, target) || !launcherPinMatches(manifest, entry, name, hashes)
      || Object.hasOwn(manifest.artifacts ?? {}, other)
      || !launcherBuildInfoMatches(info, spec, target)) fail('Native entry package identity or pin is invalid');
  const launcher = await nativeExecutable(root, spec, name.slice(0, name.length - suffix.length));
  return spec.platform === 'win32' ? engine : launcher;
}
function terminalBuildMatches(manifest, spec, target) {
  return manifest.schema === 'stackbite-rust-terminal-build-v1' && manifest.product === 'Stackbite'
    && manifest.version === spec.version && manifest.commit === spec.commit && manifest.target === target && manifest.protocol === 1;
}
function launcherPinMatches(manifest, entry, name, hashes) {
  return !!entry && Object.keys(entry).sort().join(',') === 'build_info,path,sha256'
    && entry.path === name && entry.sha256 === hashes[name] && manifest.artifacts?.[name]?.sha256 === hashes[name]
    && manifest.artifacts?.[name]?.kind === 'binary' && Number.isSafeInteger(manifest.artifacts?.[name]?.size) && !(manifest.artifacts[name].size < 1);
}
function launcherBuildInfoMatches(info, spec, target) {
  return !!info && Object.keys(info).sort().join(',') === 'binary,commit,product,protocol,target,version'
    && info.product === 'Stackbite' && info.binary === 'stackbite-launcher' && info.version === spec.version
    && info.commit === spec.commit && info.target === target && info.protocol === 1;
}
const PHONE_COMPONENTS = 'phone/stackbite-phone-components.json';
function declaresPhone(expected) {
  const phone = [...expected].some(name => name.startsWith('phone/'));
  if (phone && !expected.has(PHONE_COMPONENTS)) fail('Release Phone component manifest is not pinned');
  return phone;
}
async function validatePayload(directory, spec, { includePhone = true, proof = null } = {}) {
  const root = await payloadRoot(directory);
  const { hashes, metadata } = await pinnedDocuments(root, spec);
  const expected = expectedMembers(hashes);
  const deferPhone = declaresPhone(expected) && !includePhone;
  if (deferPhone) for (const name of expected) if (name.startsWith('phone/')) expected.delete(name);
  let actual;
  if (!proof) actual = payloadFiles(root, expected, hashes, !deferPhone);
  else {
    const before = [];
    actual = payloadFiles(root, expected, hashes, !deferPhone, { stamps: before, hash: false });
    const claimed = payloadProof.claim(root, spec, deferPhone, before);
    proof.taken = !proof.renew && payloadProof.holds(proof, root, claimed);
    if (!proof.taken) {
      const after = [];
      actual = payloadFiles(root, expected, hashes, !deferPhone, { stamps: after });
      if (payloadProof.claim(root, spec, deferPhone, after) === claimed) payloadProof.keep(proof, root, claimed);
    }
  }
  await checkMemberSet(root, spec, hashes, expected, actual);
  await checkProductIdentity(root, spec, metadata);
  return publicExecutable(root, spec, hashes);
}
module.exports = { payloadRoot, pinnedDocuments, expectedMembers, validatePayload };
