'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fail, readSmall, exists } = require('../common');
const { existingCacheDirectory } = require('../cache');
const { reachedRoot, sameLocation } = require('./layout');

const PACKAGE = path.resolve(__dirname, '../../../..');

async function admitPublication(environment, platform) {
  const notice = await removalNotice(environment, platform);
  if (notice) fail(notice);
}
/** What an unfinished removal of this installation waits for and how to finish it, or null. */
async function removalNotice(environment, platform) {
  const root = await reachedRoot(environment, platform);
  if (!await existingCacheDirectory(root)) return null;
  const journal = path.join(root, '.stackbite-uninstall.json');
  if (!await exists(journal)) return null;
  const record = JSON.parse((await readSmall(journal, 8 * 1024 * 1024)).toString('utf8').replace(/^\uFEFF/, ''));
  if (record.schema !== 'stackbite.uninstall.v1' || !['prepared', 'stopped', 'deferred', 'complete'].includes(record.phase)) {
    fail('Stackbite removal is in progress');
  }
  const current = await locatorIncarnation(root);
  const saved = record.install_identity;
  if (saved != null && (!await sameLocation(saved.root, root, platform) || !/^[a-f0-9]{32}$/.test(saved.incarnation))) fail('Invalid removal installation identity');
  if (current && (!saved || current !== saved.incarnation)) return null;
  const waiting = (Array.isArray(record.remaining) ? record.remaining : []).filter(Boolean).map(item => (item.kind === 'integration'
    ? `${item.provider || 'provider'} integration (${item.reason})` : `${item.path || item.kind} (${item.reason})`));
  const more = waiting.length > 3 ? ` and ${waiting.length - 3} more` : '';
  const { certainState } = require('../uninstall-registration');
  const other = typeof record.state === 'string' && !await certainState(record.state, root, environment, platform);
  const state = !other ? '' : platform === 'win32' ? `$env:STACKBITE_STATE_DIR='${record.state.replaceAll("'", "''")}'; `
    : `STACKBITE_STATE_DIR='${record.state.replaceAll("'", "'\\''")}' `;
  const command = `${state}node "${path.join(PACKAGE, 'packaging', 'npm', 'bin', 'stackbite.js')}" uninstall --keep-data`;
  return 'Stackbite removal is in progress and has not finished.'
    + (waiting.length ? ` Waiting for: ${waiting.slice(0, 3).join(', ')}${more}.` : '')
    + (other ? ` It belongs to the state directory ${record.state}.` : '')
    + (record.remove_data === false ? ` To finish it, run \`${command}\`.`
      : ` To finish it and keep the Rooms and Seats that are still there, run \`${command}\`. To remove them too, leave out \`--keep-data\`.`)
    + ` Then install again with \`npm install --global stackbite@${require(path.join(PACKAGE, 'package.json')).version}\` and \`stackbite setup\`.`;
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
async function acceptedRemovalWithoutCapsule(environment, platform, argv) {
  const root = await reachedRoot(environment, platform);
  if (!await existingCacheDirectory(root)) return null;
  const journal = path.join(root, '.stackbite-uninstall.json');
  let info;
  try { info = await fs.lstat(journal); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail('Unsafe removal journal');
  const bytes = await readSmall(journal, 8 * 1024 * 1024);
  const text = bytes.toString('utf8').replace(/^\uFEFF/, ''), record = JSON.parse(text);
  const saved = record?.install_identity;
  if (record?.schema !== 'stackbite.uninstall.v1' || !['prepared', 'stopped', 'deferred'].includes(record.phase)
      || record.accepted !== true || record.removal_requested !== true
      || typeof record.request_id !== 'string' || !record.request_id
      || !saved || !/^[a-f0-9]{32}$/.test(saved.incarnation) || !await sameLocation(saved.root, root, platform)) return null;
  const current = await locatorIncarnation(root);
  if (current !== null && current !== saved.incarnation) return null;
  const { mayStartSavedCommand, removalFields } = require('../uninstall-registration');
  if ((record.phase !== 'prepared' || record.recovery_command != null)
      && await mayStartSavedCommand(record, text, argv, environment, platform)) return null;
  return { journal, root: saved.root, expected: removalFields(record),
    digest: createHash('sha256').update(bytes).digest('hex') };
}
module.exports = { admitPublication, removalNotice, acceptedRemovalWithoutCapsule };
