'use strict';
// The pinned release identity of this package and its platform asset.
const { LIMITS, fail } = require('../common');
const packageVersion = require('../../../../package.json').version;

// Only a glibc Linux host (or an injected runtime report) may select the Linux release.
function checkLinuxRuntime(platform, runtime) {
  if (platform === 'linux' && (process.platform === 'linux' || Object.hasOwn(runtime, 'glibcVersionRuntime'))) {
    const glibc = Object.hasOwn(runtime, 'glibcVersionRuntime')
      ? runtime.glibcVersionRuntime : process.report.getReport().header.glibcVersionRuntime;
    if (typeof glibc !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(glibc)) {
      fail('Stackbite requires Linux x64/ARM64 with glibc; Alpine/musl Linux is unsupported. No release was downloaded.');
    }
  }
}
function checkReleaseIdentity(manifest) {
  if (manifest.schema !== 1 || manifest.version !== packageVersion || !/^[a-f0-9]{40}$/.test(manifest.commit)
      || manifest.repository !== 'Shinick-Han/stackbite') fail('Invalid pinned Stackbite release identity');
}
// The platform entry must name exactly the derived root, asset and GitHub release URL.
function checkPinnedAsset(spec, manifest, root, asset) {
  if (!spec || spec.root !== root || spec.asset !== asset
      || spec.url !== `https://github.com/${manifest.repository}/releases/download/v${manifest.version}/${asset}`
      || ![spec.sha256, spec.manifestSha256, spec.metadataSha256].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
      || !Number.isSafeInteger(spec.size) || spec.size <= 0 || spec.size > LIMITS.download) fail('Invalid pinned release asset');
}
function releaseSpec(manifest, platform = process.platform, arch = process.arch, runtime = {}) {
  const key = `${platform}-${arch}`;
  if (!['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64'].includes(key)) fail(`Stackbite does not have a native release for ${key}; supported platforms are Windows x64/ARM64, Linux x64/ARM64 and macOS arm64/x64.`);
  checkLinuxRuntime(platform, runtime);
  checkReleaseIdentity(manifest);
  const spec = manifest.platforms?.[key];
  const host = { 'win32-x64': 'windows-x64', 'win32-arm64': 'windows-arm64', 'linux-x64': 'linux-x86_64', 'linux-arm64': 'linux-arm64', 'darwin-arm64': 'macos-arm64', 'darwin-x64': 'macos-x86_64' }[key];
  const root = `stackbite-${manifest.version}-${host}-${manifest.commit.slice(0, 12)}`;
  const asset = root + (platform === 'win32' ? '.zip' : '.tar.gz');
  checkPinnedAsset(spec, manifest, root, asset);
  return { ...spec, key, platform, host, version: manifest.version, commit: manifest.commit };
}
module.exports = { releaseSpec };
