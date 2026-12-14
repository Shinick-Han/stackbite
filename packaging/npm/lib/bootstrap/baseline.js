'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fail, readSmall, exists } = require('../common');
const { existingCacheDirectory } = require('../cache');
const { settleCleanup, debtReporter } = require('../stage-cleanup');
const { installationRoot, reachedDirectory, selectedDirectory, ownLauncherLink } = require('./layout');
const { admitPublication } = require('./admission');

async function baselinePin(file, environment, platform) {
  if (environment) await selectedDirectory(path.dirname(file), environment, platform);
  else await existingCacheDirectory(path.dirname(file));
  let info;
  try { info = await fs.lstat(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) {
    const kind = info.isSymbolicLink() ? 'symlink' : info.isFile() ? 'regular' : info.isDirectory() ? 'directory' : 'other';
    fail(`Invalid installation baseline file: ${JSON.stringify(file)} (kind=${kind}, nlink=${info.nlink})`);
  }
  return { device: info.dev.toString(), inode: info.ino.toString() };
}
async function captureBaseline(environment, platform, cachedHome, packageRoot) {
  const root = installationRoot(environment, platform);
  for (const name of ['default-install.json', 'install.json']) {
    const file = path.join(root, name);
    if (!await exists(file)) continue;
    const value = JSON.parse((await readSmall(file, 16384)).toString('utf8').replace(/^\uFEFF/, ''));
    if (value.installation_id != null) {
      if (!/^[a-f0-9]{32}$/.test(value.installation_id)) fail('Invalid installation incarnation');
      return { root, incarnation: value.installation_id };
    }
    break;
  }
  const paths = ['default-install.json', 'install.json'].map(name => path.join(root, name));
  const home = platform === 'win32' ? environment.USERPROFILE || os.homedir() : environment.HOME || os.homedir();
  paths.push(...(platform === 'win32' ? ['stackbite.cmd', 'stackbite-portable.cmd', 'stackbite.exe'] : ['stackbite'])
    .map(name => path.join(home, '.local', 'bin', name)));
  const homes = new Set([cachedHome]);
  for (const file of paths.slice(0, 2)) {
    if (!await exists(file)) continue;
    const value = JSON.parse((await readSmall(file, 16384)).toString('utf8').replace(/^\uFEFF/, ''));
    if (typeof value.home === 'string' && path.isAbsolute(value.home)) homes.add(value.home);
  }
  for (const selected of homes) {
    for (const name of ['portable.json', platform === 'win32' ? 'stackbite.exe' : 'stackbite', 'stackbite.py']) {
      const file = path.join(selected, name);
      if (await baselinePin(file, environment, platform) !== null) paths.push(file);
    }
  }
  const legacy = [];
  for (const file of new Set(paths)) {
    if (packageRoot && platform !== 'win32' && file === path.join(home, '.local', 'bin', 'stackbite')
        && await exists(file) && await ownLauncherLink(file, environment, platform, packageRoot)) continue;
    legacy.push({ path: file, identity: await baselinePin(file, environment, platform) });
  }
  return legacy.some(pin => pin.identity !== null) ? { root, incarnation: null, legacy } : null;
}

async function assertBaseline(environment, platform, locator = null) {
  const raw = environment.STACKBITE_INSTALL_BASELINE;
  if (raw === undefined) return;
  if (Buffer.byteLength(raw) > 16384) fail('Invalid installation baseline');
  const expected = JSON.parse(raw), root = installationRoot(environment, platform);
  if (expected.preparation !== undefined) {
    await assertPreparationBaseline(expected, root, platform, environment);
    return;
  }
  const current = await locatorInstallationId(root, locator);
  if (expected.root !== root || expected.incarnation !== current) fail('Installation changed while staging');
  if (current === null) await assertLegacyBaseline(expected, platform, environment);
}
function libuvIdentity(platform, actual, identity) {
  return platform === 'win32' && actual && identity ? { ...identity, device: (BigInt(identity.device) & 0xffffffffn).toString() } : identity;
}
async function assertPreparationBaseline(expected, root, platform, environment) {
  const pin = expected.preparation, file = path.join(root, '.stackbite-update', 'update.lock');
  if (Object.keys(expected).sort().join(',') !== 'preparation,root' || expected.root !== root
      || !pin || Object.keys(pin).sort().join(',') !== 'identity,path' || pin.path !== file || !pin.identity) fail('Invalid installation preparation');
  const actual = await baselinePin(file, environment, platform);
  if (JSON.stringify(actual) !== JSON.stringify(libuvIdentity(platform, actual, pin.identity))) fail('Installation changed while staging');
}
async function locatorInstallationId(root, locator = null) {
  const value = await (locator ? locator() : firstLocator(root));
  return value === undefined ? null : value.installation_id ?? null;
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
async function assertLegacyBaseline(expected, platform, environment) {
  if (!Array.isArray(expected.legacy) || !expected.legacy.length || expected.legacy.length > 32) fail('Invalid legacy installation baseline');
  for (const pin of expected.legacy) {
    const actual = await baselinePin(pin.path, environment, platform);
    if (JSON.stringify(actual) !== JSON.stringify(libuvIdentity(platform, actual, pin.identity))) fail('Installation changed while staging');
  }
}

async function pinRegistration(npm, options) {
  if (!npm) return null;
  const file = path.join(npm.root, 'package.json');
  const handle = await fs.open(file, require('node:fs').constants.O_RDONLY | (require('node:fs').constants.O_NOFOLLOW || 0));
  try {
    const held = await handle.stat({ bigint: true }), root = await fs.lstat(npm.root, { bigint: true });
    const identity = { device: held.dev.toString(), inode: held.ino.toString() };
    const source = {
      packageRoot: npm.root,
      async validate() {
        const current = await fs.lstat(npm.root, { bigint: true });
        const descriptor = await require('../uninstall-registration').descriptor(options);
        if (!held.isFile() || held.nlink !== 1n || !current.isDirectory() || current.isSymbolicLink()
            || current.dev !== root.dev || current.ino !== root.ino
            || JSON.stringify(await baselinePin(file)) !== JSON.stringify(identity)
            || JSON.stringify(descriptor) !== JSON.stringify(npm)) fail('npm registration changed while staging');
      },
      async absent() {
        try { await fs.lstat(npm.root); return false; }
        catch (error) { if (error.code === 'ENOENT') return true; throw error; }
      },
      close: () => handle.close()
    };
    await source.validate();
    return source;
  } catch (error) { await handle.close(); throw error; }
}

async function settlePreparation(preparation, environment, platform, source) {
  try {
    if (!preparation.created || !source || !await source.absent()
        || await captureBaseline(environment, platform, preparation.target)) return;
    for (const [directory, pin] of preparation.directories) {
      await selectedDirectory(directory, environment, platform);
      const current = await fs.lstat(directory, { bigint: true });
      if (current.dev !== pin.dev || current.ino !== pin.ino) return;
    }
    const { file, identity, handle } = preparation;
    if (JSON.stringify(await baselinePin(file, environment, platform)) !== JSON.stringify(identity)) return;
    const held = await handle.stat({ bigint: true });
    if (!held.isFile() || held.nlink !== 1n || held.size > 1n) return;
    const bytes = Buffer.alloc(2);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (BigInt(bytesRead) !== held.size || bytesRead === 1 && bytes[0] !== 0x30) return;
    await fs.unlink(file);
    for (const [directory, pin] of preparation.directories) {
      await selectedDirectory(directory, environment, platform);
      const current = await fs.lstat(directory, { bigint: true });
      if (current.dev !== pin.dev || current.ino !== pin.ino) break;
      await fs.rmdir(directory);
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  } finally { await preparation.handle.close(); }
}

async function createdDirectories(firstCreated, candidates) {
  const directories = [];
  if (firstCreated) {
    for (const selected of candidates) {
      const createdName = path.toNamespacedPath(firstCreated), selectedName = path.toNamespacedPath(selected);
      if (selectedName === createdName || selectedName.startsWith(createdName + path.sep)) {
        directories.push([selected, await fs.lstat(selected, { bigint: true })]);
      }
    }
  }
  return directories;
}
async function openPreparationFile(file) {
  const constants = require('node:fs').constants;
  try {
    return { handle: await fs.open(file, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW || 0), 0o600), created: true };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { handle: await fs.open(file, constants.O_RDWR | (constants.O_NOFOLLOW || 0)), created: false };
  }
}
async function reservePreparation(environment, platform, target, source) {
  if (Object.hasOwn(environment, 'STACKBITE_INSTALL_BASELINE')) return null;
  let baseline = await captureBaseline(environment, platform, target, source?.packageRoot);
  if (baseline) {
    environment.STACKBITE_INSTALL_BASELINE = JSON.stringify(baseline);
    return null;
  }
  const root = installationRoot(environment, platform), directory = path.join(root, '.stackbite-update');
  await admitPublication(environment, platform);
  await selectedDirectory(directory, environment, platform);
  const reached = await reachedDirectory(directory, environment, platform);
  for (const start of new Set([root, path.dirname(reached)])) {
    for (let parent = start; ; parent = path.dirname(parent)) {
      if (await exists(path.join(parent, '.git'))) fail('Refusing installation preparation in a source repository');
      if (parent === path.dirname(parent)) break;
    }
  }
  if (source) await source.validate();
  const firstCreated = await fs.mkdir(reached, { recursive: true, mode: 0o700 });
  await selectedDirectory(directory, environment, platform);
  const directories = await createdDirectories(firstCreated, [reached, path.dirname(reached)]);
  const file = path.join(reached, 'update.lock');
  const { handle, created } = await openPreparationFile(file);
  let preparation;
  try {
    const held = await handle.stat({ bigint: true });
    const identity = await baselinePin(file, environment, platform);
    if (!held.isFile() || held.nlink !== 1n || JSON.stringify(identity) !== JSON.stringify({ device: held.dev.toString(), inode: held.ino.toString() })) fail('Invalid installation preparation');
    preparation = { handle, file, identity, created, directories, target };
    baseline = { root, preparation: { path: path.join(directory, 'update.lock'), identity } };
    environment.STACKBITE_INSTALL_BASELINE = JSON.stringify(baseline);
    if (source) await source.validate();
    await admitPublication(environment, platform);
    await assertBaseline(environment, platform);
    return preparation;
  } catch (error) {
    await settleCleanup({ failed: true, error }, () => preparation
      ? settlePreparation(preparation, environment, platform, source) : handle.close(),
    { kind: 'installation preparation', path: file }, debtReporter(process.stderr));
    throw error;
  }
}
module.exports = { assertBaseline, onceLocator, pinRegistration, settlePreparation, reservePreparation };
