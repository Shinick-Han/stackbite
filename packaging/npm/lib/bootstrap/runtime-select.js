'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readSmall, exists } = require('../common');
const { existingCacheDirectory } = require('../cache');
const { payloadRoot, pinnedDocuments, expectedMembers, validatePayload } = require('./payload');
const { installationRoot, selectedDirectory, sameLocation } = require('./layout');

function runtimeName(spec, qualified = false) {
  const commit = spec.commit.slice(0, 12), version = spec.version + (qualified ? `-pin${spec.sha256.slice(0, 10)}` : '');
  return spec.platform === 'win32' ? `${version}-${commit}` : `stackbite-${version}-${spec.host}-${commit}`;
}
async function pinnedTarget(runtime, spec) {
  const canonical = path.join(runtime, runtimeName(spec));
  if (!await exists(canonical)) return canonical;
  try { await pinnedDocuments(await payloadRoot(canonical), spec); return canonical; }
  catch (error) { if (/manifest or metadata SHA-256 mismatch/.test(error.message)) return path.join(runtime, runtimeName(spec, true)); throw error; }
}
async function portableMetadata(root) {
  try { return JSON.parse((await readSmall(path.join(root, 'portable.json'), 16384)).toString('utf8')); }
  catch { return null; }
}
function portableMatches(value, spec) {
  return !!value && typeof value === 'object' && value.product === 'Stackbite' && value.command === 'stackbite'
    && value.version === spec.version && value.commit === spec.commit
    && (Object.hasOwn(value, 'platform') ? value.platform : spec.platform === 'win32' ? spec.host : undefined) === spec.host;
}
function runtimeDirectory(environment, platform) {
  return path.join(installationRoot(environment, platform), 'app');
}
async function establishedLocator(root) {
  for (const name of ['default-install.json', 'install.json']) {
    const locator = path.join(root, name);
    if (!await exists(locator)) continue;
    const saved = JSON.parse((await readSmall(locator, 16384)).toString('utf8').replace(/^\uFEFF/, ''));
    return saved && typeof saved.home === 'string' && path.isAbsolute(saved.home)
      && typeof saved.state === 'string' && path.isAbsolute(saved.state)
      && /^[a-f0-9]{32}$/.test(saved.installation_id) ? saved : null;
  }
  return null;
}
async function firstLocator(root) {
  for (const name of ['default-install.json', 'install.json']) {
    const file = path.join(root, name);
    if (!await exists(file)) continue;
    return JSON.parse((await readSmall(file, 16384)).toString('utf8').replace(/^\uFEFF/, ''));
  }
  return undefined;
}
function onceLocator(root) {
  let read = null;
  return () => (read ??= firstLocator(root));
}
async function installationLocator(environment, platform) {
  const root = installationRoot(environment, platform);
  return await selectedDirectory(root, environment, platform) ? establishedLocator(root) : null;
}
async function sameRelease(home, spec) {
  let root;
  try { root = await payloadRoot(home); } catch { return null; }
  return portableMatches(await portableMetadata(root), spec) ? root : null;
}
async function anotherPin(root) {
  try {
    const hashes = JSON.parse((await readSmall(path.join(root, 'SHA256SUMS.json'))).toString('utf8'));
    expectedMembers(hashes);
    const metadata = await readSmall(path.join(root, 'portable.json'), 16384);
    return hashes['portable.json'] === createHash('sha256').update(metadata).digest('hex');
  } catch { return false; }
}
async function selectedImage(environment, spec, saved) {
  if (!saved) return null;
  for (const home of [environment.STACKBITE_HOME, saved.home]) {
    if (typeof home !== 'string' || !path.isAbsolute(home)) continue;
    const root = await sameRelease(home, spec);
    if (!root) continue;
    try { await pinnedDocuments(root, spec); }
    catch (error) { if (await anotherPin(root)) continue; throw error; }
    return path.resolve(home);
  }
  return null;
}
module.exports = { runtimeName, pinnedTarget, runtimeDirectory, installationLocator, firstLocator, onceLocator, selectedImage };
