'use strict';
// What the launcher knows about links on the way to its files: the npm registration of this
// package, the command links npm made for it, and whose link a layout path may follow.
const fs = require('node:fs/promises');
const path = require('node:path');

const BINS = [['stackbite', 'packaging/npm/bin/stackbite.js'], ['stackbite-room', 'packaging/npm/bin/stackbite-room.js']];

function declaredBins(bin) {
  return [BINS.slice(0, 1), BINS].find(shape => bin && Object.keys(bin).length === shape.length
    && shape.every(([name, relative]) => bin[name] === relative)) || null;
}

// pnpm, yarn, `npm link` and Nix place the package through a directory link or a hard link to their store.
async function linkedPackage(root) {
  if (!(await fs.lstat(root)).isDirectory() || await fs.realpath(root) !== root) return true;
  const info = await fs.lstat(path.join(root, 'package.json'));
  return !info.isFile() || info.nlink !== 1;
}

/** The global npm prefix this package is registered in; null when npm does not manage it. A removal refuses a linked package. */
async function registration(packageRoot, platform = process.platform, removing = false) {
  const root = path.resolve(packageRoot);
  const modules = path.dirname(root);
  if (path.basename(root) !== 'stackbite' || path.basename(modules) !== 'node_modules') return null;
  if (await linkedPackage(root)) {
    if (removing) throw new Error('Linked npm registration preserved; remove it through its original package manager');
    return null;
  }
  const packageFile = path.join(root, 'package.json');
  await commandParent(packageFile);
  if (await projectLocalPackage(root)) throw new Error('Source npm package preserved');
  const metadata = JSON.parse(await fs.readFile(packageFile, 'utf8'));
  if (metadata.name !== 'stackbite') throw new Error('Foreign npm package registration preserved');
  const prefix = globalPrefix(modules, platform);
  if (prefix === null || await projectLocal(prefix)) return null;
  return prefix;
}

async function projectLocalPackage(root) {
  try { await fs.lstat(path.join(root, '.git')); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

function globalPrefix(modules, platform) {
  const prefix = path.dirname(modules);
  if (prefix.split(path.sep).some(part => part === '_npx' || part === '.pnpm')) return null;
  if (platform === 'win32') return prefix;
  return path.basename(prefix) === 'lib' ? path.dirname(prefix) : null;
}

async function projectLocal(prefix) {
  for (const name of ['package.json', '.git']) {
    try { await fs.lstat(path.join(prefix, name)); return true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return false;
}

async function captureShim(shim, entry, relative) {
  await commandParent(shim);
  let info;
  try { info = await fs.lstat(shim); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (info.isSymbolicLink()) {
    const target = await fs.readlink(shim);
    if (path.resolve(path.dirname(shim), target) !== entry) throw new Error('Foreign npm command preserved');
    return { path: shim, info, target };
  }
  const data = await fs.readFile(shim);
  if (!info.isFile() || info.nlink !== 1 || data.length > 128 * 1024 || !data.toString('utf8').replaceAll('\\', '/').includes(relative)) throw new Error('Foreign npm command preserved');
  return { path: shim, info, data };
}

async function ownCommandLink(file, packageRoot, platform) {
  if (platform === 'win32') return false;
  const prefix = await registration(packageRoot, platform);
  const bin = prefix !== null && BINS.find(([name]) => file === path.join(prefix, 'bin', name));
  if (!bin) return false;
  const before = await fs.lstat(file);
  if (!before.isSymbolicLink() || before.nlink !== 1) return false;
  const relative = bin[1];
  const metadata = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  if (!declaredBins(metadata.bin)?.includes(bin)) return false;
  const entry = path.join(packageRoot, relative);
  const target = await fs.readlink(file);
  if (target !== path.relative(path.dirname(file), entry) && target !== entry) return false;
  await commandParent(entry);
  const info = await fs.lstat(entry);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return false;
  const captured = await captureShim(file, entry, relative);
  const after = await fs.lstat(file);
  return captured && sameIdentity(before, captured.info) && sameIdentity(before, after)
    && after.isSymbolicLink() && after.nlink === 1;
}

async function commandParent(file) {
  if (!await ancestorsAreDirectories(file)) throw new Error('Linked npm command preserved');
}

const sameIdentity = (a, b) => a.dev === b.dev && a.ino === b.ino;

async function ancestorsAreDirectories(location) {
  for (let parent = path.dirname(location); ; parent = path.dirname(parent)) {
    try { const info = await fs.lstat(parent); if (!info.isDirectory() || info.isSymbolicLink()) return false; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (parent === path.dirname(parent)) return true;
  }
}

const OTHER_OWNER = 'the link is owned by another user';
const SHARED_HOLDER = 'the directory holding the link can be rewritten by another user';
const SYSTEM = 'S-1-5-18', ADMINISTRATORS = 'S-1-5-32-544';
const TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
const PATHS = 'STACKBITE_LAYOUT_LINK_PATHS';
const SID = /^S-1-\d+(?:-\d+)+$/;

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$PSModuleAutoLoadingPreference = 'None'",
  '$sid = [System.Security.Principal.SecurityIdentifier]',
  "try { [Console]::Out.WriteLine([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value) } catch { [Console]::Out.WriteLine('-') }",
  `foreach ($p in $env:${PATHS}.Split('|')) { try { [Console]::Out.WriteLine(([System.Security.AccessControl.DirectorySecurity]::new($p, 'Owner')).GetOwner($sid).Value) } catch { [Console]::Out.WriteLine('-') } }`,
].join('; ');

function variable(environment, name) {
  const key = Object.keys(environment).find(key => key.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : environment[key];
}

function readWindowsOwners(paths, { environment = process.env, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!paths.every(item => typeof item === 'string' && path.win32.isAbsolute(item) && !/[|\0\r\n]/.test(item))) {
      throw new Error('owner read needs absolute Windows paths');
    }
    const system = variable(environment, 'SystemRoot') || variable(environment, 'windir');
    if (!system || !path.win32.isAbsolute(system)) throw new Error('SystemRoot is not set');
    const child = { [PATHS]: paths.join('|') };
    for (const [name, value] of Object.entries(environment)) {
      if (![PATHS.toLowerCase(), 'psmodulepath'].includes(name.toLowerCase())) child[name] = value;
    }
    const fsSync = require('node:fs');
    const devNull = require('node:os').devNull;
    const shell = path.win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SCRIPT];
    let nulIn, nulErr, proc;
    try {
      nulIn = fsSync.openSync(devNull, 'r');
      nulErr = fsSync.openSync(devNull, 'w');
      proc = require('node:child_process').spawn(shell, args, {
        env: child,
        windowsHide: true,
        stdio: [nulIn, 'pipe', nulErr],
      });
    } catch {
      return reject(new Error('owner read failed'));
    } finally {
      if (nulIn !== undefined) { try { fsSync.closeSync(nulIn); } catch {} }
      if (nulErr !== undefined) { try { fsSync.closeSync(nulErr); } catch {} }
    }
    let stdout = '', settled = false, timedOut = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch {}
      try { proc.stdout.destroy(); } catch {}
      try { proc.unref(); } catch {}
      finish(new Error('owner read timed out'));
    }, timeout);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 1024 * 1024) {
        try { proc.kill(); } catch {}
        try { proc.stdout.destroy(); } catch {}
        try { proc.unref(); } catch {}
        finish(new Error('owner read failed'));
      }
    });
    proc.on('error', () => finish(new Error('owner read failed')));
    proc.on('close', code => {
      if (timedOut) return finish(new Error('owner read timed out'));
      if (code !== 0) return finish(new Error('owner read failed'));
      const lines = stdout.trim().split(/\r?\n/).map(line => SID.test(line) ? line : null);
      if (lines.length !== paths.length + 1) return finish(new Error('owner read failed'));
      finish(null, { user: lines[0], owners: lines.slice(1) });
    });
  });
}

async function judgeWindowsLink(link, holder, options = {}) {
  let read;
  try { read = await (options.read || readWindowsOwners)([link, holder], options); }
  catch (error) { return { owner: null, holderOwner: null, reason: OTHER_OWNER, detail: error.message }; }
  const { user, owners: [owner, holderOwner] } = read;
  const trusted = sid => sid === SYSTEM || sid === ADMINISTRATORS || sid === TRUSTED_INSTALLER || (user !== null && sid === user);
  const answer = (reason, detail) => ({ owner, holderOwner, reason, detail });
  if (owner === null) return answer(OTHER_OWNER, 'the owner of the link could not be read');
  if (!trusted(owner)) return answer(OTHER_OWNER, `the link is owned by ${owner}, not by ${user ?? 'this user (unknown)'} or the system`);
  if (holderOwner === null) return answer(SHARED_HOLDER, 'the owner of the directory holding the link could not be read');
  if (!trusted(holderOwner)) return answer(SHARED_HOLDER, `the directory holding the link is owned by ${holderOwner}, not by ${user ?? 'this user (unknown)'} or the system`);
  return answer(null, null);
}

function linkRefused(link, target, owner, reason) {
  const error = new Error(`Not following link ${link} -> ${target ?? '(target unreadable)'} (owner ${owner ?? 'unknown'}): ${reason}`);
  return Object.assign(error, { code: 'STACKBITE_LINK_REFUSED', link, target, owner, reason });
}

const pathParts = text => text.split(path.sep).filter(part => part && part !== '.');

// Group write keeps a directory private only for the user's own group (gid == uid).
const privateMode = (info, uid, gid) => (info.mode & 0o002) === 0
  && ((info.mode & 0o020) === 0 || (info.gid === gid && gid === uid));

async function followLayoutLink(given) {
  given = path.resolve(given);
  const uid = typeof process.geteuid === 'function' ? process.geteuid() : null;
  const trusted = owner => owner === 0 || owner === uid;
  let current = path.parse(given).root, links = 0;
  const pending = pathParts(given.slice(current.length));
  while (pending.length) {
    const name = pending.shift();
    if (name === '..') { current = path.dirname(current); continue; }
    const candidate = path.join(current, name);
    let info;
    try { info = await fs.lstat(candidate); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { resolved: path.join(candidate, ...pending), links };
    }
    if (!info.isSymbolicLink()) { current = candidate; continue; }
    let target = null;
    try { target = await fs.readlink(candidate); } catch {}
    let owner = info.uid;
    if (uid === null) {
      const verdict = await judgeWindowsLink(candidate, current);
      owner = verdict.owner;
      if (verdict.reason) throw linkRefused(candidate, target, owner, verdict.reason);
    } else {
      if (!trusted(owner)) throw linkRefused(candidate, target, owner, OTHER_OWNER);
      const holder = await fs.stat(current);
      if (!trusted(holder.uid) || (!privateMode(holder, uid, process.getegid()) && (holder.mode & 0o1000) === 0)) {
        throw linkRefused(candidate, target, owner, SHARED_HOLDER);
      }
    }
    if (target === null) throw linkRefused(candidate, null, owner, 'the link target cannot be read');
    if (links === 40) throw linkRefused(candidate, target, owner, 'more than 40 links on the path');
    links += 1;
    if (path.isAbsolute(target)) {
      current = path.parse(target).root;
      pending.unshift(...pathParts(target.slice(current.length)));
    } else pending.unshift(...pathParts(target));
  }
  return { resolved: current, links };
}

module.exports = { registration, ownCommandLink, followLayoutLink, judgeWindowsLink, readWindowsOwners, privateMode,
  OTHER_OWNER, SHARED_HOLDER };
