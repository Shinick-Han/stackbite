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
function previousCacheHome(home, cache, platform) {
  const spelling = value => platform === 'win32' ? value.toLowerCase() : value;
  return typeof home === 'string' && path.isAbsolute(home) && /^v1-[a-f0-9]{64}$/.test(path.basename(home))
    && !!cache && spelling(path.dirname(path.resolve(home))) === spelling(cache);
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
async function literalPath(home) {
  if (!path.isAbsolute(home) || path.resolve(home) !== home) return false;
  for (let ancestor = home; ; ancestor = path.dirname(ancestor)) {
    let info = null;
    try { info = await fs.lstat(ancestor); } catch (error) { if (error.code !== 'ENOENT') return false; }
    if (info?.isSymbolicLink() || info && await exists(path.join(ancestor, '.git'))) return false;
    if (ancestor === path.dirname(ancestor)) return true;
  }
}
async function formerCache(home, spec) {
  if (typeof home !== 'string' || !/^v1-[a-f0-9]{64}$/.test(path.basename(home))
      || path.basename(path.dirname(home)) !== 'stackbite') return null;
  try {
    if (!await literalPath(home) || !(await fs.lstat(home)).isDirectory()) return null;
  } catch { return null; }
  return portableMatches(await portableMetadata(home), spec) ? home : null;
}
async function formerSelection(saved, environment, spec) {
  const state = environment.STACKBITE_STATE_DIR;
  if (state && !await sameLocation(path.resolve(state), saved?.state, spec.platform)) return null;
  return formerCache(saved?.home, spec);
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
async function selectedImage(environment, spec, cache, saved, former) {
  if (!saved || previousCacheHome(saved.home, cache, spec.platform)) return null;
  for (const home of [environment.STACKBITE_HOME, saved.home]) {
    if (typeof home !== 'string' || !path.isAbsolute(home) || home === former) continue;
    const root = await sameRelease(home, spec);
    if (!root) continue;
    try { await pinnedDocuments(root, spec); }
    catch (error) { if (await anotherPin(root)) continue; throw error; }
    return path.resolve(home);
  }
  return null;
}
async function verifiedImage(home, spec) {
  if (!home) return null;
  try { await validatePayload(home, spec); } catch { return null; }
  return home;
}
async function previousImage(legacy, cache, spec) {
  return await existingCacheDirectory(cache) && await exists(legacy) ? verifiedImage(legacy, spec) : null;
}
module.exports = { runtimeName, pinnedTarget, previousCacheHome, formerCache, formerSelection, runtimeDirectory, installationLocator, selectedImage, verifiedImage, previousImage };
