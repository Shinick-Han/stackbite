'use strict';
// The installation layout as the user selected it and as the engine reaches it.
const path = require('node:path');
const os = require('node:os');
const { inside } = require('../common');
const { existingCacheDirectory, resolveCacheDirectory } = require('../cache');

function installationRoot(environment, platform) {
  const home = environment.USERPROFILE || environment.HOME || os.homedir();
  // Python's locator/control root is distinct from npm's cache root.
  return platform === 'win32'
    ? path.resolve(environment.LOCALAPPDATA || home, 'Stackbite')
    : path.resolve(environment.XDG_DATA_HOME || path.join(environment.HOME || home, '.local', 'share'), 'stackbite');
}
// Resolve only user-selected directory roots. Managed descendants, including
// the installation root and update directory, must still be real directories.
function selectedRoot(directory, environment, platform) {
  const home = environment.USERPROFILE || environment.HOME || os.homedir();
  const data = platform === 'win32' ? environment.LOCALAPPDATA || home
    : environment.XDG_DATA_HOME || path.join(environment.HOME || home, '.local', 'share');
  // The launcher directory is a platform location too: a linked ~/.local or
  // ~/.local/bin is the user's layout, resolved once like the other roots.
  const roots = [data, home, path.join(home, '.local', 'bin')].map(root => path.resolve(root)).sort((a, b) => b.length - a.length);
  return roots.find(root => directory === root || inside(root, directory));
}
// `directory` as the engine reaches it. The user's layout ends at the selected
// directory, or at the installation root when `directory` is that root or
// below it (the root may itself be the user's link). Every link up to that
// boundary is followed under the engine's own rule (followLayoutLink), which
// refuses by name a link the engine would not follow, so nothing is read or
// written through one. Everything below the boundary stays as written, so a
// link in a managed descendant is still refused by the caller's check.
async function reachedDirectory(directory, environment, platform) {
  const selected = selectedRoot(directory, environment, platform);
  if (!selected) return directory;
  const root = installationRoot(environment, platform);
  const boundary = directory === root || inside(root, directory) ? root : selected;
  const { followLayoutLink } = require('../uninstall-registration');
  return path.join((await followLayoutLink(boundary)).resolved, path.relative(boundary, directory));
}
async function selectedDirectory(directory, environment, platform) {
  return existingCacheDirectory(await reachedDirectory(directory, environment, platform));
}
// The installation root where it really is, for what is read and held there.
const reachedRoot = (environment, platform) => reachedDirectory(installationRoot(environment, platform), environment, platform);
// One directory under two spellings: the engine records real paths, while this
// package spells the user's layout as given (a linked HOME or XDG directory).
// Existing ancestors are resolved; a part that does not exist yet is compared
// as written.
async function sameLocation(a, b, platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || !path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  if (a === b) return true;
  const spelling = value => platform === 'win32' ? value.toLowerCase() : value;
  try { return spelling(await resolveCacheDirectory(a)) === spelling(await resolveCacheDirectory(b)); }
  catch { return false; }
}
// npm's own command link at the launcher path. npm runs its package from the
// resolved path, so with npm's prefix at a linked ~/.local the package's
// prefix is the link's target: the launcher name is compared there too, with
// its user-selected root resolved once as selectedDirectory reads it. The link
// object itself is the same, and ownCommandLink verifies it unchanged.
async function ownLauncherLink(file, environment, platform, packageRoot) {
  const { ownCommandLink } = require('../uninstall-registration');
  if (await ownCommandLink(file, packageRoot, platform)) return true;
  const resolved = path.join(await reachedDirectory(path.dirname(file), environment, platform), path.basename(file));
  return resolved !== file && ownCommandLink(resolved, packageRoot, platform);
}
module.exports = { installationRoot, reachedDirectory, selectedDirectory, reachedRoot, sameLocation, ownLauncherLink };
