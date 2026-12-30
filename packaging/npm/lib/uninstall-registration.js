'use strict';
// The npm side of `stackbite uninstall`: it tells the native uninstaller which global npm
// package started it, and removes that package itself only when nothing native is installed.
const fs = require('node:fs/promises');
const path = require('node:path');
const { registration } = require('./bootstrap/layout-link');

const NPM_UNINSTALL = ['--ignore-scripts', '--offline', '--no-audit', '--no-fund'];

function npmRejected(reason) {
  return Object.assign(new Error(reason), { npmRejected: true });
}

async function verifiedNpmRoot(directory) {
  const root = await fs.realpath(directory);
  const metadataFile = path.join(root, 'package.json');
  const info = await fs.lstat(metadataFile);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw npmRejected('npm metadata is not a file');
  let metadata;
  try { metadata = JSON.parse(await fs.readFile(metadataFile, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError) throw npmRejected('npm metadata is not JSON'); throw error; }
  const bin = metadata && typeof metadata.bin === 'object' && metadata.bin !== null ? metadata.bin.npm : undefined;
  if (metadata?.name !== 'npm' || typeof metadata.version !== 'string' || typeof bin !== 'string'
      || path.posix.normalize(bin.replaceAll('\\', '/')) !== 'bin/npm-cli.js') throw npmRejected('npm metadata mismatch');
  const cli = path.join(root, 'bin', 'npm-cli.js');
  const cliInfo = await fs.lstat(cli);
  if (!cliInfo.isFile() || cliInfo.isSymbolicLink() || await fs.realpath(cli) !== cli) throw npmRejected('npm CLI target mismatch');
  return cli;
}

/** The npm CLI of the registration's own prefix or of the Node that runs this launcher, by its metadata. */
async function npmProgram(nodeExecutable, options = {}) {
  const windows = (options.platform || process.platform) === 'win32';
  const places = [['prefix', async () => options.prefix || null], ['node', async () => {
    const node = await fs.realpath(nodeExecutable);
    return windows ? path.dirname(node) : path.dirname(path.dirname(node));
  }]];
  const checked = [];
  for (const [kind, place] of places) {
    try {
      const base = await place();
      if (base) return await verifiedNpmRoot(windows ? path.join(base, 'node_modules', 'npm') : path.join(base, 'lib', 'node_modules', 'npm'));
      checked.push({ kind, reason: 'absent' });
    } catch (error) {
      if (!error.npmRejected && !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'EISDIR'].includes(error.code)) throw error;
      checked.push({ kind, reason: error.npmRejected ? error.message : (error.code === 'ENOENT' ? 'absent' : error.code) });
    }
  }
  const error = new Error('No verified npm CLI was found (checked '
    + checked.map(item => `${item.kind}: ${item.reason}`).join(', ') + ')');
  throw Object.assign(error, { code: 'STACKBITE_NPM_CLI_UNAVAILABLE', checked });
}

function registrationRemains(prefix, unavailable, platform) {
  const quoted = platform === 'win32' ? `'${prefix.replace(/['‘’‚‛]/g, quote => quote + quote)}'`
    : `'${prefix.replaceAll("'", "'\\''")}'`;
  const remains = new Error(`Stackbite native removal completed; the npm registration remains at ${prefix}. `
    + `${unavailable.message}. Remove it with: npm uninstall --global --prefix ${quoted} stackbite`);
  return Object.assign(remains, { code: 'STACKBITE_NPM_REGISTRATION_REMAINS', nativeCompleted: true,
    registrationPrefix: prefix, removalCommand: ['npm', 'uninstall', '--global', '--prefix', prefix, 'stackbite'],
    checked: unavailable.checked });
}

function explicitApply(argv) {
  const allowed = new Set(['--all', '--keep-data', '--apply', '--yes', '--json']);
  return ['uninstall', 'delete'].includes(argv[0]) && argv.slice(1).every(arg => allowed.has(arg))
    && !(argv.includes('--all') && argv.includes('--keep-data'));
}

/** The global registration of this package and the npm that can remove it, for the native uninstaller. */
async function descriptor(options = {}) {
  const root = options.packageRoot || path.resolve(__dirname, '../../..');
  const prefix = await registration(root, options.platform || process.platform, options.removing);
  if (prefix === null) return null;
  const node = options.nodeExecutable || process.execPath;
  let cli = options.npmCli;
  if (!cli) {
    try { cli = await npmProgram(node, { ...options, prefix }); }
    catch (error) {
      if (error.code === 'STACKBITE_NPM_CLI_UNAVAILABLE') Object.assign(error, { registrationRoot: root, registrationPrefix: prefix });
      throw error;
    }
  }
  return { root, prefix, node: await fs.realpath(node), cli: await fs.realpath(cli) };
}

async function optionalDescriptor(options = {}) {
  try { return { npm: await descriptor(options), unavailable: null }; }
  catch (error) { if (error.code !== 'STACKBITE_NPM_CLI_UNAVAILABLE') throw error; return { npm: null, unavailable: error }; }
}

/** After a finished native removal that had no npm to call: the package that is still there is named. */
async function settleWithoutNpm(argv, result, unavailable, platform = process.platform) {
  if (!unavailable || !explicitApply(argv) || result.signal || result.code !== 0) return result;
  try { await fs.lstat(unavailable.registrationRoot); }
  catch (error) { if (error.code === 'ENOENT') return result; throw error; }
  throw registrationRemains(unavailable.registrationPrefix, unavailable, platform);
}

function nativeLocations(environment, platform, prefix, cache) {
  const home = (platform === 'win32' ? environment.USERPROFILE || environment.HOME : environment.HOME) || require('node:os').homedir();
  const data = platform === 'win32' ? environment.LOCALAPPDATA || home : environment.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const root = path.join(data, platform === 'win32' ? 'Stackbite' : 'stackbite');
  const roots = [root,
    ...(platform === 'win32' ? [path.join(environment.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Stackbite')] : [
      path.join(environment.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'stackbite'),
      path.join(environment.XDG_CACHE_HOME || path.join(home, '.cache'), 'stackbite')]),
    ...[cache, environment.STACKBITE_HOME, environment.STACKBITE_STATE_DIR].filter(Boolean)];
  const commands = platform === 'win32' ? ['stackbite.cmd', 'stackbite-portable.cmd', 'stackbite.exe', 'stackbite.exe.next'] : ['stackbite'];
  for (const name of commands) {
    const native = path.join(home, '.local', 'bin', name);
    if (native !== (platform === 'win32' ? path.join(prefix, name) : path.join(prefix, 'bin', name))) roots.push(native);
  }
  return { root, roots: [...new Set(roots.map(location => path.resolve(location)))] };
}

/** Whether a location holds nothing installed: it is absent, or folders with no file but the lock a cancelled setup left. */
async function nothingInstalled(location, lock) {
  let info;
  try { info = await fs.lstat(location); } catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  if (location === lock) {
    return info.isFile() && !info.isSymbolicLink()
      && (info.size === 0 || (info.size === 1 && await fs.readFile(location, 'utf8') === '0'));
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return false;
  for (const name of await fs.readdir(location)) if (!await nothingInstalled(path.join(location, name), lock)) return false;
  return true;
}

/**
 * `stackbite uninstall` with no runtime to hand the removal to. When nothing native is on disk
 * either, the npm package is all there is and npm removes it; otherwise null.
 */
async function registrationOnly(argv, environment, launch, options = {}) {
  if (!explicitApply(argv)) return null;
  const platform = options.platform || process.platform;
  const packageRoot = options.packageRoot || path.resolve(__dirname, '../../..');
  const prefix = await registration(packageRoot, platform, true);
  if (prefix === null) return null;
  const { root, roots } = nativeLocations(environment, platform, prefix, options.cache);
  const preparation = path.join(root, '.stackbite-update');
  for (const location of roots) if (!await nothingInstalled(location, path.join(preparation, 'update.lock'))) return null;
  const node = options.nodeExecutable || process.execPath;
  let cli = options.npmCli;
  if (!cli) {
    try { cli = await npmProgram(node, { ...options, prefix }); }
    catch (error) { if (error.code !== 'STACKBITE_NPM_CLI_UNAVAILABLE') throw error; throw registrationRemains(prefix, error, platform); }
  }
  await fs.rm(path.join(preparation, 'update.lock'), { force: true });
  for (const folder of [preparation, root]) await fs.rmdir(folder).catch(() => {});
  await launch(node, [cli, 'uninstall', '--global', '--prefix', prefix, 'stackbite', ...NPM_UNINSTALL],
    { ...environment, npm_config_update_notifier: 'false' }, options);
  try { await fs.lstat(packageRoot); }
  catch (error) { if (error.code === 'ENOENT') return { code: 0, signal: null }; throw error; }
  throw registrationRemains(prefix, new Error('npm did not remove the package'), platform);
}

module.exports = { registration, npmProgram, explicitApply, descriptor, optionalDescriptor, settleWithoutNpm, registrationOnly };
