'use strict';
const path = require('node:path');
const { exists, fail } = require('./common');
const { cacheDirectory } = require('./cache');
const { parseSetup, stageReporter } = require('./setup');
const timing = require('./startup-timing');
const { releaseSpec } = require('./bootstrap/release-pin');
const { validatePayload } = require('./bootstrap/payload');
const { pinnedTarget, runtimeDirectory } = require('./bootstrap/runtime-select');
const { ensureBinary, launchNative } = require('./bootstrap/ensure');
const { descriptor, optionalDescriptor, settleWithoutNpm, explicitApply, registrationOnly } = require('./uninstall-registration');

async function coldAnswer(argv, spec, runtime, { stdout = process.stdout, stderr = process.stderr }) {
  if (argv.length !== 1 || !['--version', '--help', '-h'].includes(argv[0])) return null;
  try { if (await exists(await pinnedTarget(runtime, spec))) return null; } catch { return null; }
  if (argv[0] === '--version') {
    stdout.write(`Stackbite ${spec.version} (${spec.commit})\n`);
    stderr.write('Stackbite: this is the pinned release; its runtime is not installed yet. Run stackbite setup to install it.\n');
  } else {
    stdout.write('usage: stackbite [--help | --version] | stackbite setup [--check] | stackbite [COMMAND ...]\n\n'
      + `The pinned Stackbite ${spec.version} runtime is not installed yet. Run stackbite setup to\n`
      + 'install it (or run any command); stackbite --help then shows the full reference.\n');
  }
  return { code: 0, signal: null };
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
  const spec = releaseSpec(manifest, platform, options.arch || process.arch, options);
  const runtime = options.runtime || runtimeDirectory(environment, platform);
  const cold = await coldAnswer(argv, spec, runtime, options);
  if (cold) return cold;
  let { npm } = !removing ? await optionalDescriptor(options) : { npm: null };
  let unavailable = null;
  // The registration npm reported at entry must still be the one a publication records.
  const registrationSource = npm && { async validate() {
    if (JSON.stringify(await descriptor(options)) !== JSON.stringify(npm)) fail('npm registration changed while staging');
  } };
  if (npm) environment.STACKBITE_NPM_REGISTRATION = JSON.stringify(npm);
  let installed;
  try { installed = await timing.phase(environment, 'launcher.ensure', () => ensureBinary(spec, { ...options,
    environment, registrationSource,
    cache: options.cache || cacheDirectory(environment, platform),
    readOnly: Boolean(argv[0]?.startsWith('-')) && argv.some(word => READ_ONLY.includes(word)),
    checkOnly: removing || setup?.checkOnly || false, reportCached: Boolean(setup), reuseSelected: !removing,
    progress: options.progress || stageReporter(options.stderr || process.stderr) })); }
  catch (error) {
    // No runtime to hand the removal to: when nothing native is installed, npm removes the package.
    const registration = removing ? await registrationOnly(argv, environment, launchNative, options) : null;
    if (registration) return registration;
    throw error;
  }
  if (setup) return { code: 0, signal: null };
  timing.mark(environment, 'launcher.exec');
  if (removing && explicitApply(argv)) ({ npm, unavailable } = await optionalDescriptor({ ...options, removing }));
  const result = await launchNative(installed.executable, argv, { ...environment,
    ...(npm ? { STACKBITE_NPM_REGISTRATION: JSON.stringify(npm) } : {}),
    STACKBITE_HOME: path.resolve(installed.home) }, options);
  return settleWithoutNpm(argv, result, unavailable, platform);
}
module.exports = { releaseSpec, validatePayload, ensureBinary, launchNative, main };
