'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { LIMITS, fail, hashFile, exists } = require('../common');
const { download } = require('../download');
const { extractArchive } = require('../archive');
const { cacheDirectory, existingCacheDirectory, resolveCacheDirectory } = require('../cache');
const timing = require('../startup-timing');
const payloadProof = require('../payload-proof');
const { createStage, removeStage, settleCleanup, debtReporter } = require('../stage-cleanup');
const { olderManagedImage, profileNeedsRepair, reportCommandResolution } = require('../command-resolution');
const { validatePayload } = require('./payload');
const { installationRoot, selectedDirectory, reachedRoot } = require('./layout');
const { admitPublication } = require('./admission');
const { assertBaseline, onceLocator, settlePreparation, reservePreparation } = require('./baseline');
const { runtimeName, pinnedTarget, previousCacheHome, formerCache, formerSelection, runtimeDirectory, installationLocator, selectedImage, verifiedImage, previousImage } = require('./runtime-select');

async function publishCache(payload, target, spec, options) {
  const root = installationRoot(options.environment, spec.platform);
  const locator = onceLocator(root);
  await assertBaseline(options.environment, spec.platform, locator);
  let word = options.readOnly ? 'stage' : 'cache', migrate = false;
  const saved = options.existing || options.setup ? await locator() : undefined;
  // An image of this release outside `app` runs in place; selecting would only copy it.
  if (options.setup && saved !== undefined && (!options.existing || payload === target)) word = 'select';
  else if (options.existing && saved === undefined) migrate = true;
  else if (options.existing) {
    const descriptor = options.environment.STACKBITE_NPM_REGISTRATION;
    migrate = previousCacheHome(saved.home, options.cache, spec.platform)
      || !!await formerSelection(saved, options.environment, spec)
      || await olderManagedImage(saved, payload, spec, options.environment, root);
    if (!migrate && typeof saved.home === 'string' && path.isAbsolute(saved.home)
        && typeof saved.state === 'string' && path.isAbsolute(saved.state) && /^[a-f0-9]{32}$/.test(saved.installation_id)
        && (!descriptor || JSON.stringify(saved.npm_registration) === JSON.stringify(JSON.parse(descriptor)))) {
      if (await profileNeedsRepair(saved, spec, options.environment, root)) {
        await repairLaunchers(payload, spec, options);
      }
      return;
    }
  }
  const engine = path.join(payload, 'stackbite' + (spec.platform === 'win32' ? '.exe' : ''));
  const argv = options.existing && !migrate && word === 'cache' ? ['--record-install', target]
    : ['--record-install', target, '-', payload, word];
  const result = await launchNative(engine, argv, { ...options.environment, STACKBITE_HOME: payload }, options);
  if (result.code !== 0 || result.signal) fail('Runtime publication was refused');
}

async function repairLaunchers(home, spec, options) {
  const engine = path.join(home, 'stackbite' + (spec.platform === 'win32' ? '.exe' : ''));
  try {
    const result = await launchNative(engine, ['--record-install', home, '-', 'reconcile'],
      { ...options.environment, STACKBITE_HOME: home }, options);
    return result.code === 0 && !result.signal;
  } catch { return false; }
}

async function ensureBinary(spec, { cache = cacheDirectory(), runtime = null, downloadImpl = download, extractImpl = extractArchive,
  checkOnly = false, readOnly = false, reportCached = false, reuseSelected = false, progress = () => {},
  environment = process.env, publishImpl = publishCache, registrationSource = null, ...options } = {}) {
  cache = await resolveCacheDirectory(cache);
  environment = { ...environment };
  runtime = path.resolve(runtime || runtimeDirectory(environment, spec.platform));
  if (!checkOnly) {
    await admitPublication(environment, spec.platform);
    await existingCacheDirectory(cache);
  }
  const cacheKey = createHash('sha256').update(JSON.stringify([spec.version, spec.commit, spec.key, spec.sha256])).digest('hex');
  const legacy = path.join(cache, `v1-${cacheKey}`);
  const runtimeSelected = await selectedDirectory(runtime, environment, spec.platform);
  const target = runtimeSelected ? await pinnedTarget(runtime, spec) : path.join(runtime, runtimeName(spec));
  let preparation = null;
  const prepare = async () => { preparation = await reservePreparation(environment, spec.platform, target, registrationSource); };
  if (!checkOnly && !readOnly) await prepare();
  const publication = { ...options, environment, cache, setup: reportCached, readOnly };
  const primary = { failed: false, error: undefined };
  const reportDebt = options.cleanupReport || debtReporter(options.stderr || process.stderr);
  const settled = (installed, repair = false) => commandResolution(installed, spec, environment, {
    ...options, showExecutable: !checkOnly,
    repair: repair ? () => repairLaunchers(installed.home, spec, { ...options, environment }) : undefined,
  });
  try {
    if (registrationSource) await registrationSource.validate();
    if (!checkOnly) await assertBaseline(environment, spec.platform);
    const published = (runtimeSelected || await selectedDirectory(runtime, environment, spec.platform)) && await exists(target);
    const saved = !published && reuseSelected ? await installationLocator(environment, spec.platform) : null;
    const former = !published && reuseSelected ? await formerCache(saved?.home, spec) : null;
    const home = published ? target
      : reuseSelected && await selectedImage(environment, spec, cache, saved, former)
        || (checkOnly ? (await existingCacheDirectory(cache) && await exists(legacy) ? legacy : former) : null);
    if (home) {
      if (checkOnly || reportCached) progress('validate');
      const proof = checkOnly || reportCached ? null
        : payloadProof.select(environment, await reachedRoot(environment, spec.platform));
      const installed = { home, executable: await validatePayload(home, spec, { proof }) };
      if (proof?.taken) timing.mark(environment, 'launcher.payload_proof');
      if (!checkOnly && !readOnly) await publishImpl(home, target, spec, { ...publication, existing: true });
      if (checkOnly || reportCached) progress('ready');
      return reportCached ? settled(installed, !checkOnly) : installed;
    }
    if (checkOnly) throw notCached();
    if (readOnly) await prepare();
    const previous = await previousImage(legacy, cache, spec) || await verifiedImage(former, spec);
    if (previous) {
      progress('publish');
      await admitPublication(environment, spec.platform);
      await assertBaseline(environment, spec.platform);
      if (registrationSource) await registrationSource.validate();
      await publishImpl(previous, target, spec, { ...publication, existing: false });
      progress('validate-published');
      const installed = { home: target, executable: await validatePayload(target, spec) };
      progress('ready');
      return settled(installed);
    }
    await admitPublication(environment, spec.platform);
    await assertBaseline(environment, spec.platform);
    if (registrationSource) await registrationSource.validate();
    const staging = await createStage();
    const staged = { failed: false, error: undefined };
    try {
      const { payload } = await stageRelease(spec, staging, { downloadImpl, extractImpl, progress });
      progress('publish');
      await admitPublication(environment, spec.platform);
      await assertBaseline(environment, spec.platform);
      if (registrationSource) await registrationSource.validate();
      await publishImpl(payload, target, spec, { ...publication, existing: false });
      progress('validate-published');
      const installed = { home: target, executable: await validatePayload(target, spec) };
      progress('ready');
      return settled(installed);
    } catch (error) { staged.failed = true; staged.error = error; throw error; }
    finally { await settleCleanup(staged, () => removeStage(staging), { kind: 'staging', path: staging }, reportDebt); }
  } catch (error) { primary.failed = true; primary.error = error; throw error; }
  finally {
    if (preparation) {
      await settleCleanup(primary, () => settlePreparation(preparation, environment, spec.platform, registrationSource),
        { kind: 'installation preparation', path: preparation.file, required: true }, reportDebt);
    }
  }
}
async function commandResolution(installed, spec, environment, options) {
  await (options.commandCheck || reportCommandResolution)({ spec, installed, environment,
    packageRoot: options.packageRoot, spawnImpl: options.spawnImpl, stderr: options.stderr,
    repair: options.repair, showExecutable: options.showExecutable });
  return installed;
}
function notCached() {
  return Object.assign(new Error('Pinned runtime is not cached; run stackbite setup.'), { code: 'STACKBITE_NOT_CACHED' });
}
async function stageRelease(spec, staging, { downloadImpl, extractImpl, progress }) {
  const archive = path.join(staging, spec.asset), extraction = path.join(staging, 'extract');
  await fs.mkdir(extraction, { mode: 0o700 });
  progress('download');
  await downloadImpl(spec, archive);
  progress('archive');
  if (downloadImpl !== download && ((await fs.stat(archive)).size !== spec.size
      || await hashFile(archive, LIMITS.download) !== spec.sha256)) fail('Pinned archive SHA-256 or size mismatch');
  progress('extract');
  await extractImpl(archive, extraction, spec);
  const payload = path.join(extraction, spec.root);
  progress('validate');
  return { payload, executable: await validatePayload(payload, spec) };
}
async function launchNative(executable, argv, environment, { spawnImpl = spawn, signalSource = process } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(executable, argv, { env: environment, stdio: 'inherit', shell: false });
    const handlers = new Map();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      const handler = () => child.kill(signal);
      handlers.set(signal, handler);
      signalSource.on(signal, handler);
    }
    function cleanup() { for (const [signal, handler] of handlers) signalSource.removeListener(signal, handler); }
    child.once('error', () => { cleanup(); reject(new Error('Cannot start the verified native Stackbite executable')); });
    child.once('exit', (code, signal) => { cleanup(); resolve({ code, signal }); });
  });
}
module.exports = { ensureBinary, stageRelease, launchNative };
