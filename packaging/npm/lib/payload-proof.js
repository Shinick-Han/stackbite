'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');

const ENVIRONMENT = 'STACKBITE_PACKAGE_PROOF';
const SCHEMA = 'stackbite-npm-payload-proof-v1';
const DIRECTORY = ['.stackbite-update', 'package-proof'];
const MAX_RECORD = 4096;

// Group write keeps a path private only for the user's own group (gid == uid).
const privateMode = (info, uid, gid) => (info.mode & 0o002) === 0
  && ((info.mode & 0o020) === 0 || (info.gid === gid && gid === uid));
function owned(info) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return true;
  return info.uid === process.getuid() && privateMode(info, process.geteuid(), process.getegid());
}
function store(root) {
  try {
    let directory = root;
    for (const name of [null, ...DIRECTORY]) {
      if (name) directory = path.join(directory, name);
      const info = fs.lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || !owned(info)) return null;
    }
    return directory;
  } catch { return null; }
}
function select(environment, root) {
  const mode = environment[ENVIRONMENT];
  if (mode === 'off') return null;
  const directory = store(root);
  return directory ? { store: directory, renew: mode === 'verify', taken: false } : null;
}
function stamp(relative, resolved) {
  const info = fs.lstatSync(resolved, { bigint: true });
  return [relative, String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
}
function claim(root, spec, stamps) {
  return createHash('sha256').update(JSON.stringify([SCHEMA, root, spec.key, spec.version, spec.commit,
    spec.manifestSha256, spec.metadataSha256, false, stamps])).digest('hex');
}
function recordPath(proof, root) {
  return path.join(proof.store, createHash('sha256').update(root).digest('hex').slice(0, 32) + '.npm.json');
}
function holds(proof, root, value) {
  try {
    const file = recordPath(proof, root), info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_RECORD || !owned(info)) return false;
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.keys(document).sort().join(',') === 'claim,schema' && document.schema === SCHEMA && document.claim === value;
  } catch { return false; }
}
function keep(proof, root, value) {
  const file = recordPath(proof, root);
  let temporary = null, created = false;
  try {
    temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const fd = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    try { fs.writeFileSync(fd, JSON.stringify({ schema: SCHEMA, claim: value })); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } catch {
    if (created && temporary) { try { fs.unlinkSync(temporary); } catch {} }
  }
}

module.exports = { ENVIRONMENT, SCHEMA, select, stamp, claim, holds, keep, privateMode };
