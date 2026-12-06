'use strict';
// Which runtime image this pin names, adopts or reuses.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readSmall, exists } = require('../common');
const { existingCacheDirectory } = require('../cache');
const { payloadRoot, pinnedDocuments, expectedMembers, validatePayload } = require('./payload');
const { installationRoot, selectedDirectory, sameLocation } = require('./layout');

// Durable runtime images share the standalone installer's versioned app root,
// with its live-reference retention and removal inventory. The disposable
// cache only holds images of the previous layout, which may be adopted.
// A different archive of the same version and commit (for example a signed
// rebuild) gets a sibling qualified by its pinned archive digest, so an image
// another installer or pin published is never replaced or run under this pin.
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
// Bounded portable.json of an image; null when absent, linked, oversized or malformed.
async function portableMetadata(root) {
  try { return JSON.parse((await readSmall(path.join(root, 'portable.json'), 16384)).toString('utf8')); }
  catch { return null; }
}
// The release identity Python's former-cache check compares (Windows may omit platform).
function portableMatches(value, spec) {
  return !!value && typeof value === 'object' && value.product === 'Stackbite' && value.command === 'stackbite'
    && value.version === spec.version && value.commit === spec.commit
    && (Object.hasOwn(value, 'platform') ? value.platform : spec.platform === 'win32' ? spec.host : undefined) === spec.host;
}
// An absolute literal path with no linked ancestor and no source repository.
async function literalPath(home) {
  if (!path.isAbsolute(home) || path.resolve(home) !== home) return false;
  for (let ancestor = home; ; ancestor = path.dirname(ancestor)) {
    let info = null;
    try { info = await fs.lstat(ancestor); } catch (error) { if (error.code !== 'ENOENT') return false; }
    if (info?.isSymbolicLink() || info && await exists(path.join(ancestor, '.git'))) return false;
    if (ancestor === path.dirname(ancestor)) return true;
  }
}
// A previous-layout cache image recorded by a host with another cache root:
// the shape and portable identity Python's _former_cache_image accepts. This
// classifies the file only; no environment state changes it. It is only read.
async function formerCache(home, spec) {
  if (typeof home !== 'string' || !/^v1-[a-f0-9]{64}$/.test(path.basename(home))
      || path.basename(path.dirname(home)) !== 'stackbite') return null;
  try {
    if (!await literalPath(home) || !(await fs.lstat(home)).isDirectory()) return null;
  } catch { return null; }
  return portableMatches(await portableMetadata(home), spec) ? home : null;
}
// A former cache selection this run may migrate: the engine moves a selection
// only under its own state, so a per-run STACKBITE_STATE_DIR never does. The
// engine reads a legacy HELM_STATE_DIR only when STACKBITE_STATE_DIR is absent
// (even empty, the canonical name wins). It decides again under its locks.
async function formerSelection(saved, environment, spec) {
  const state = Object.hasOwn(environment, 'STACKBITE_STATE_DIR') ? environment.STACKBITE_STATE_DIR : environment.HELM_STATE_DIR;
  if (state && !await sameLocation(path.resolve(state), saved?.state, spec.platform)) return null;
  return formerCache(saved?.home, spec);
}
function runtimeDirectory(environment, platform) {
  return path.join(installationRoot(environment, platform), 'app');
}
// This root's first locator, when it fully names an installation: the same
// shape publishCache keeps without rewriting its home.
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
// The image root when its portable identity is this release; null otherwise.
async function sameRelease(home, spec) {
  let root;
  try { root = await payloadRoot(home); } catch { return null; }
  return portableMatches(await portableMetadata(root), spec) ? root : null;
}
// Another archive of this release (a re-signed build) carries its own valid
// checksum manifest that pins its portable.json. A damaged image does not.
async function anotherPin(root) {
  try {
    const hashes = JSON.parse((await readSmall(path.join(root, 'SHA256SUMS.json'))).toString('utf8'));
    expectedMembers(hashes);
    const metadata = await readSmall(path.join(root, 'portable.json'), 16384);
    return hashes['portable.json'] === createHash('sha256').update(metadata).digest('hex');
  } catch { return false; }
}
// An image the established installation already selects outside app/: an
// explicit STACKBITE_HOME, else the locator's home. Another release or pin is
// skipped; an image of this release must otherwise carry this package's pinned
// documents, and the caller then validates its whole payload, so a damaged image
// of this release is refused, not replaced. Publication keeps the locator's
// home, except that a cache image (this host's or a former host's) is never run
// in place.
// `saved` is the caller's installationLocator and `former` its formerCache(saved.home).
async function selectedImage(environment, spec, cache, saved, former) {
  // A previous-cache selection keeps its existing migration path.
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
// An image of this exact pinned identity, when it passes the full pinned
// validation. It is only read; a live process may use it.
async function verifiedImage(home, spec) {
  if (!home) return null;
  try { await validatePayload(home, spec); } catch { return null; }
  return home;
}
async function previousImage(legacy, cache, spec) {
  return await existingCacheDirectory(cache) && await exists(legacy) ? verifiedImage(legacy, spec) : null;
}
module.exports = { runtimeName, pinnedTarget, previousCacheHome, formerCache, formerSelection, runtimeDirectory, installationLocator, selectedImage, verifiedImage, previousImage };
