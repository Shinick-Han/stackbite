'use strict';
const path = require('node:path');
const os = require('node:os');
const { inside } = require('../common');
const { existingCacheDirectory, resolveCacheDirectory } = require('../cache');

function installationRoot(environment, platform) {
  const home = environment.USERPROFILE || environment.HOME || os.homedir();
  return platform === 'win32'
    ? path.resolve(environment.LOCALAPPDATA || home, 'Stackbite')
    : path.resolve(environment.XDG_DATA_HOME || path.join(environment.HOME || home, '.local', 'share'), 'stackbite');
}
function selectedRoot(directory, environment, platform) {
  const home = environment.USERPROFILE || environment.HOME || os.homedir();
  const data = platform === 'win32' ? environment.LOCALAPPDATA || home
    : environment.XDG_DATA_HOME || path.join(environment.HOME || home, '.local', 'share');
  const roots = [data, home, path.join(home, '.local', 'bin')].map(root => path.resolve(root)).sort((a, b) => b.length - a.length);
  return roots.find(root => directory === root || inside(root, directory));
}
async function reachedDirectory(directory, environment, platform) {
  const selected = selectedRoot(directory, environment, platform);
  if (!selected) return directory;
  const root = installationRoot(environment, platform);
  const boundary = directory === root || inside(root, directory) ? root : selected;
  const { followLayoutLink } = require('./layout-link');
  return path.join((await followLayoutLink(boundary)).resolved, path.relative(boundary, directory));
}
async function selectedDirectory(directory, environment, platform) {
  return existingCacheDirectory(await reachedDirectory(directory, environment, platform));
}
async function sameLocation(a, b, platform) {
  if (typeof a !== 'string' || typeof b !== 'string' || !path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  if (a === b) return true;
  const spelling = value => platform === 'win32' ? value.toLowerCase() : value;
  try { return spelling(await resolveCacheDirectory(a)) === spelling(await resolveCacheDirectory(b)); }
  catch { return false; }
}
module.exports = { installationRoot, reachedDirectory, selectedDirectory, sameLocation };
