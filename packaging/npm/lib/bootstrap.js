'use strict';
const path = require('node:path');
const { fail, exists } = require('./common');
const { download } = require('./download');
const { extractArchive } = require('./archive');
const { cacheDirectory } = require('./cache');
const { parseSetup, stageReporter } = require('./setup');
const timing = require('./startup-timing');
const { createStage, removeStage, settleCleanup, debtReporter } = require('./stage-cleanup');
const { releaseSpec } = require('./bootstrap/release-pin');
const { payloadRoot, pinnedDocuments, validatePayload } = require('./bootstrap/payload');
const { installationRoot, selectedDirectory } = require('./bootstrap/layout');
const { acceptedRemovalWithoutCapsule, removalNotice } = require('./bootstrap/admission');
const { pinRegistration } = require('./bootstrap/baseline');
const { pinnedTarget, runtimeDirectory } = require('./bootstrap/runtime-select');
const { ensureBinary, stageRelease, launchNative } = require('./bootstrap/ensure');

async function continueAcceptedRemoval(spec, argv, environment, options) {
  const pending = await acceptedRemovalWithoutCapsule(environment, spec.platform, argv);
  if (!pending) return null;
  const staging = await createStage();
  let retained = false;
  const staged = { failed: false, error: undefined };
  try {
    const { payload, executable } = await stageRelease(spec, staging, {
      downloadImpl: options.downloadImpl || download, extractImpl: options.extractImpl || extractArchive,
      progress: options.progress || stageReporter(options.stderr || process.stderr) });
    if (JSON.stringify(await acceptedRemovalWithoutCapsule(environment, spec.platform, argv)) !== JSON.stringify(pending)) {
      fail('Stackbite removal changed while staging its runtime; nothing was run');
    }
    const registrationTools = require('./uninstall-registration');
    const { npm, unavailable } = await registrationTools.optionalDescriptor(options);
    const result = await launchNative(executable, argv, { ...environment,
      ...(npm ? { STACKBITE_NPM_REGISTRATION: JSON.stringify(npm) } : {}),
      STACKBITE_UNINSTALL_EXPECTED: JSON.stringify(pending.expected),
      STACKBITE_HOME: path.resolve(payload) }, options);
    retained = await require('./damaged-runtime').stageNeeded(pending.journal, staging, { ...pending, executable });
    return await registrationTools.settleWithoutNpm(argv, result, unavailable, options.platform || process.platform);
  } catch (error) { staged.failed = true; staged.error = error; throw error; }
  finally {
    if (!retained) {
      await settleCleanup(staged, () => removeStage(staging), { kind: 'staging', path: staging },
        debtReporter(options.stderr || process.stderr));
    }
  }
}
async function coldAnswer(argv, spec, runtime, environment, { stdout = process.stdout, stderr = process.stderr }) {
  if (argv.length !== 1 || !['--version', '--help', '-h'].includes(argv[0])) return null;
  try { if (await exists(await pinnedTarget(runtime, spec))) return null; } catch { return null; }
  const removal = await removalNotice(environment, spec.platform).catch(() => null);
  if (removal) stderr.write(`Stackbite: ${removal}\n`);
  if (argv[0] === '--version') {
    stdout.write(`Stackbite ${spec.version} (${spec.commit})\n`);
    if (!removal) stderr.write('Stackbite: this is the pinned release; its runtime is not installed yet. Run stackbite setup to install it.\n');
  } else {
    stdout.write('usage: stackbite [--help | --version] | stackbite setup [--check] | stackbite [COMMAND ...]\n\n'
      + `The pinned Stackbite ${spec.version} runtime is not installed yet. Run stackbite setup to\n`
      + 'install it (or run any command); stackbite --help then shows the full reference.\n');
  }
  return { code: 0, signal: null };
}
async function damagedRuntime(spec, runtime, environment, error) {
  try {
    runtime = path.resolve(runtime);
    if (!await selectedDirectory(runtime, environment, spec.platform)) return null;
    const target = await pinnedTarget(runtime, spec);
    if (!await exists(target)) return null;
    await pinnedDocuments(await payloadRoot(target), spec);
    try { await validatePayload(target, spec); return null; }
    catch (failure) {
      return failure.message !== error.message ? null : { target, reason: failure.message,
        again: () => damagedRuntime(spec, runtime, environment, error) };
    }
  } catch { return null; }
}
async function damagedOutcome(error, argv, spec, damaged, environment, options) {
  if (!damaged) throw error;
  const recovery = require('./damaged-runtime');
  const result = recovery.answer(argv, spec, damaged, options)
    || await recovery.remove(argv, spec, damaged, environment, {
      stageRelease: (pinned, staging) => stageRelease(pinned, staging, {
        downloadImpl: options.downloadImpl || download, extractImpl: options.extractImpl || extractArchive,
        progress: options.progress || stageReporter(options.stderr || process.stderr) }),
      createStage, removeStage, settleCleanup, launchNative, diagnose: damaged.again,
      reportDebt: options.cleanupReport || debtReporter(options.stderr || process.stderr),
      journal: path.join(installationRoot(environment, spec.platform), '.stackbite-uninstall.json') }, options);
  if (result) return result;
  throw recovery.explain(error, spec, damaged);
}
const READ_ONLY = ['--version', '--status', '--help', '--state-path', '-h'];
async function main(argv = process.argv.slice(2), options = {}) {
  const setup = parseSetup(argv);
  if (setup && setup.help) { (options.stdout || process.stdout).write('Usage: stackbite setup [--check]\n'); return { code: 0, signal: null }; }
  const removing = ['uninstall', 'delete'].includes(argv[0]);
  const manifest = options.manifest || require('../release.json');
  const platform = options.platform || process.platform;
  const environment = { ...(options.environment || process.env) };
  delete environment.STACKBITE_NPM_REGISTRATION;
  delete environment.STACKBITE_UNINSTALL_EXPECTED;
  const { optionalDescriptor, settleWithoutNpm, explicitApply, expectedRemoval } = require('./uninstall-registration');
  let { npm } = !removing ? await optionalDescriptor(options) : { npm: null };
  let unavailable = null, expected = null;
  const registrationSource = await pinRegistration(npm, options);
  try {
    if (npm) environment.STACKBITE_NPM_REGISTRATION = JSON.stringify(npm);
    const spec = releaseSpec(manifest, platform, options.arch || process.arch, options);
    const runtime = options.runtime || runtimeDirectory(environment, platform);
    const cold = await coldAnswer(argv, spec, runtime, environment, options);
    if (cold) return cold;
    let installed;
    try { installed = await timing.phase(environment, 'launcher.ensure', () => ensureBinary(spec, { ...options,
      environment, registrationSource,
      cache: options.cache || cacheDirectory(environment, platform),
      readOnly: Boolean(argv[0]?.startsWith('-')) && argv.some(word => READ_ONLY.includes(word)),
      checkOnly: removing || setup?.checkOnly || false, reportCached: Boolean(setup), reuseSelected: !removing,
      progress: options.progress || stageReporter(options.stderr || process.stderr) })); }
    catch (error) {
      const damaged = await damagedRuntime(spec, runtime, environment, error);
      if (!removing) return await damagedOutcome(error, argv, spec, damaged, environment, options);
      const { resumeWithoutRuntime, registrationOnly } = require('./uninstall-registration');
      const recovered = await resumeWithoutRuntime(argv, environment, launchNative, options);
      if (recovered) return recovered;
      if (error.code === 'STACKBITE_NOT_CACHED' && explicitApply(argv)) {
        const continued = await continueAcceptedRemoval(spec, argv, environment, options);
        if (continued) return continued;
      }
      const registration = await registrationOnly(argv, environment, launchNative, options);
      if (registration) return registration;
      return await damagedOutcome(error, argv, spec, damaged, environment, options);
    }
    if (setup) return { code: 0, signal: null };
    timing.mark(environment, 'launcher.exec');
    if (removing && explicitApply(argv)) {
      ({ npm, unavailable } = await optionalDescriptor(options));
      expected = await expectedRemoval(environment, platform);
    }
    const result = await launchNative(installed.executable, argv, { ...environment,
      ...(npm ? { STACKBITE_NPM_REGISTRATION: JSON.stringify(npm) } : {}),
      ...(expected ? { STACKBITE_UNINSTALL_EXPECTED: JSON.stringify(expected) } : {}),
      STACKBITE_HOME: path.resolve(installed.home) }, options);
    return settleWithoutNpm(argv, result, unavailable, platform);
  } finally { if (registrationSource) await registrationSource.close(); }
}
module.exports = { releaseSpec, validatePayload, ensureBinary, launchNative, main };
