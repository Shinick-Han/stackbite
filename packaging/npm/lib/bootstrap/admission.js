'use strict';
// Removal-journal admission: what a pending removal allows this package to publish or continue.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fail, readSmall, exists } = require('../common');
const { existingCacheDirectory } = require('../cache');
const { reachedRoot, sameLocation } = require('./layout');

// Before a runtime is available, read the SAME journal without creating any
// product directory. The verified bundled engine repeats this under OS locks
// and owns cache/locator publication. This read is not a JavaScript flock.
async function admitPublication(environment, platform) {
  const root = await reachedRoot(environment, platform);
  if (!await existingCacheDirectory(root)) return;
  const journal = path.join(root, '.stackbite-uninstall.json');
  if (!await exists(journal)) return;
  const record = JSON.parse((await readSmall(journal, 8 * 1024 * 1024)).toString('utf8').replace(/^\uFEFF/, ''));
  if (record.schema !== 'stackbite.uninstall.v1' || !['prepared', 'stopped', 'deferred', 'complete'].includes(record.phase)) {
    fail('Stackbite removal is in progress');
  }
  const current = await locatorIncarnation(root);
  const saved = record.install_identity;
  if (saved != null && (!await sameLocation(saved.root, root, platform) || !/^[a-f0-9]{32}$/.test(saved.incarnation))) fail('Invalid removal installation identity');
  if (current && (!saved || current !== saved.incarnation)) return;
  fail('Stackbite removal is in progress');
}
async function locatorIncarnation(root) {
  for (const name of ['default-install.json', 'install.json']) {
    const locator = path.join(root, name);
    if (!await exists(locator)) continue;
    const value = JSON.parse((await readSmall(locator, 16384)).toString('utf8').replace(/^\uFEFF/, ''));
    if (!value || Array.isArray(value) || typeof value !== 'object'
        || (value.installation_id != null && !/^[a-f0-9]{32}$/.test(value.installation_id))) fail('Invalid Stackbite installation locator');
    return value.installation_id ?? null;
  }
  return null;
}
// An accepted removal of the CURRENT installation that stopped before its
// capsule existed (no recovery_command). Only a release-pinned runtime from this
// package can continue it. The digest binds the same request bytes until launch.
async function acceptedRemovalWithoutCapsule(environment, platform) {
  const root = await reachedRoot(environment, platform);
  if (!await existingCacheDirectory(root)) return null;
  const journal = path.join(root, '.stackbite-uninstall.json');
  let info;
  try { info = await fs.lstat(journal); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail('Unsafe removal journal');
  const bytes = await readSmall(journal, 8 * 1024 * 1024);
  const record = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  const saved = record?.install_identity;
  if (record?.schema !== 'stackbite.uninstall.v1' || record.phase !== 'prepared' || record.accepted !== true
      || record.removal_requested !== true || record.recovery_command != null
      || typeof record.request_id !== 'string' || !record.request_id
      || !saved || !/^[a-f0-9]{32}$/.test(saved.incarnation) || !await sameLocation(saved.root, root, platform)) return null;
  // A reinstall after this request (another incarnation) is not this removal's target.
  const current = await locatorIncarnation(root);
  if (current !== null && current !== saved.incarnation) return null;
  return { journal, request: record.request_id, incarnation: saved.incarnation,
    digest: createHash('sha256').update(bytes).digest('hex') };
}
module.exports = { admitPublication, acceptedRemovalWithoutCapsule };
