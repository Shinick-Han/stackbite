'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { inside, hashFile } = require('./common');

const HELP = ['--help', '-h'];
const removal = argv => ['uninstall', 'delete'].includes(argv[0]);
const done = { code: 1, signal: null };

function advice(spec, damaged) {
  return `the installed Stackbite ${spec.version} runtime failed verification (${damaged.reason}) and was not run.\n`
    + 'Repair: run stackbite uninstall --keep-data (data and hooks are kept), then stackbite setup; if removal\n'
    + `also removed the npm command, first run npm install --global stackbite@${spec.version}.\n`
    + 'Remove: run stackbite uninstall (stackbite uninstall --preview lists the plan first).\n'
    + 'Removal downloads a private verified copy of the pinned runtime for that command only.\n';
}

function answer(argv, spec, damaged, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const single = argv.length === 1 ? argv[0] : null;
  if (single === '--version') stdout.write(`Stackbite ${spec.version} (${spec.commit})\n`);
  else if (HELP.includes(single)) {
    stdout.write('usage: stackbite [--help | --version] | stackbite setup [--check] | stackbite uninstall [--preview [--json]] [--keep-data | --all]\n\n'
      + `This is the pinned Stackbite ${spec.version} launcher. Its installed runtime is damaged, so the full\n`
      + 'reference is unavailable until it is repaired.\n');
  } else if (removal(argv) && argv.slice(1).some(arg => HELP.includes(arg))) {
    stdout.write(`usage: stackbite ${argv[0]} [-h] [--keep-data | --all] [--preview] [--apply] [--json] [--yes]\n\n`
      + 'Remove Stackbite. --preview lists removal targets without changes; --json prints that\n'
      + 'plan as JSON; --keep-data keeps data and hooks; --all also removes selected product data and owned provider hooks.\n');
  } else return null;
  stderr.write('Stackbite: ' + advice(spec, damaged));
  return done;
}

function explain(error, spec, damaged) {
  error.message = `${error.message}\nStackbite: ${advice(spec, damaged).trimEnd()}`;
  error.code ??= 'STACKBITE_RUNTIME_DAMAGED';
  return error;
}

async function stageNeeded(journal, staging, pending) {
  let record;
  try {
    const info = await fs.lstat(journal);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) return true;
    record = JSON.parse((await fs.readFile(journal, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) { return error.code !== 'ENOENT'; }
  const runtime = record?.parent_resume?.runtime?.path;
  if (typeof runtime !== 'string' || !path.isAbsolute(runtime)) return false;
  if (pending && record.request_id !== pending.expected.request_id) {
    // Another request keeps this stage only if it replaced the pending one and its helper runs from here.
    const { supersedes } = record;
    if (supersedes?.request_id !== pending.expected.request_id || record.install_identity?.root !== pending.root
        || supersedes.install_identity?.root !== pending.root
        || supersedes.install_identity.incarnation !== pending.expected.incarnation
        || record.parent_resume.runtime.sha256 !== await hashFile(pending.executable)) return false;
  }
  return [staging, await fs.realpath(staging)].some(root => inside(root, path.resolve(runtime)));
}

async function remove(argv, spec, damaged, environment, tools, options = {}) {
  const registrationTools = require('./uninstall-registration');
  const apply = registrationTools.explicitApply(argv);
  const preview = removal(argv) && argv.includes('--preview') && argv.slice(1).every(arg => ['--preview', '--json'].includes(arg));
  if (!apply && !preview) return null;
  const stderr = options.stderr || process.stderr;
  stderr.write(`Stackbite: the installed Stackbite ${spec.version} runtime failed verification (${damaged.reason}) and is not run.\n`
    + 'Stackbite: this command uses a private verified copy of the pinned runtime instead.\n');
  const expected = apply ? await registrationTools.expectedRemoval(environment, spec.platform) : null;
  const staging = await tools.createStage();
  const outcome = { failed: false, error: undefined };
  let retained = false;
  try {
    let staged;
    try { staged = await tools.stageRelease(spec, staging); }
    catch (error) {
      throw new Error(`${damaged.reason}\nStackbite: a private verified copy of the pinned runtime could not be prepared (${error.message}). `
        + 'Nothing was run or removed. Retry when GitHub release downloads are reachable.');
    }
    const current = await tools.diagnose();
    if (!current || current.target !== damaged.target || current.reason !== damaged.reason) {
      throw new Error('Stackbite installation changed while staging its runtime; nothing was run');
    }
    if (apply && JSON.stringify(await registrationTools.expectedRemoval(environment, spec.platform)) !== JSON.stringify(expected)) {
      throw new Error('Stackbite removal changed while staging its runtime; nothing was run');
    }
    const { npm, unavailable } = apply ? await registrationTools.optionalDescriptor(options) : { npm: null, unavailable: null };
    const result = await tools.launchNative(staged.executable, argv, { ...environment,
      ...(npm ? { STACKBITE_NPM_REGISTRATION: JSON.stringify(npm) } : {}),
      ...(expected ? { STACKBITE_UNINSTALL_EXPECTED: JSON.stringify(expected) } : {}),
      STACKBITE_HOME: path.resolve(staged.payload) }, options);
    retained = await stageNeeded(tools.journal, staging);
    return registrationTools.settleWithoutNpm(argv, result, unavailable, options.platform || process.platform);
  } catch (error) { outcome.failed = true; outcome.error = error; throw error; }
  finally {
    if (!retained) {
      await tools.settleCleanup(outcome, () => tools.removeStage(staging), { kind: 'staging', path: staging }, tools.reportDebt);
    }
  }
}

module.exports = { answer, explain, remove, stageNeeded };
