'use strict';
const crypto = require('node:crypto');
const { LIMITS, fail } = require('../common');
const packageVersion = require('../../../../package.json').version;
const UPDATE_PUBLIC_KEY = '8910d4d36ae948cbefa74589712333f991aa6292023bc8a3b5f36ab997c00553';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function checkLinuxRuntime(platform, runtime) {
  if (platform === 'linux' && (process.platform === 'linux' || Object.hasOwn(runtime, 'glibcVersionRuntime'))) {
    const glibc = Object.hasOwn(runtime, 'glibcVersionRuntime')
      ? runtime.glibcVersionRuntime : process.report.getReport().header.glibcVersionRuntime;
    if (typeof glibc !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(glibc)) {
      fail('Stackbite requires Linux x64/ARM64 with glibc; Alpine/musl Linux is unsupported. No release was downloaded.');
    }
    const [major, minor] = glibc.split('.').map(Number);
    if (major < 2 || (major === 2 && minor < 28)) {
      fail('Stackbite requires Linux x64/ARM64 with glibc 2.28+ (found ' + glibc + '). No release was downloaded.');
    }
  }
}
function checkReleaseIdentity(manifest) {
  if (manifest.schema !== 1 || manifest.version !== packageVersion || !/^[a-f0-9]{40}$/.test(manifest.commit)
      || manifest.repository !== 'Shinick-Han/stackbite') fail('Invalid pinned Stackbite release identity');
}
function checkPinnedAsset(spec, manifest, root, asset) {
  if (!spec || spec.root !== root || spec.asset !== asset
      || spec.url !== `https://github.com/${manifest.repository}/releases/download/v${manifest.version}/${asset}`
      || ![spec.sha256, spec.manifestSha256, spec.metadataSha256].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
      || !Number.isSafeInteger(spec.size) || spec.size <= 0 || spec.size > LIMITS.download) fail('Invalid pinned release asset');
}
function verifyReleaseSignature(spec, manifest, host, publicKey) {
  const signature = typeof spec.signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(spec.signature) ? Buffer.from(spec.signature, 'base64') : null;
  const message = Buffer.from('Stackbite portable update v1\n' + JSON.stringify({ commit: manifest.commit, platform: host,
    schema: 'stackbite-update-v1', sha256: spec.sha256, version: manifest.version }), 'utf8');
  if (!signature || signature.toString('base64') !== spec.signature || typeof publicKey !== 'string' || !/^[a-f0-9]{64}$/.test(publicKey)
      || !crypto.verify(null, message, crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, 'hex')]),
        format: 'der', type: 'spki' }), signature)) fail('Release signature could not be verified; reinstall the stackbite npm package.');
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
  verifyReleaseSignature(spec, manifest, host, Object.hasOwn(runtime, 'updatePublicKey') ? runtime.updatePublicKey : UPDATE_PUBLIC_KEY);
  return { ...spec, key, platform, host, version: manifest.version, commit: manifest.commit };
}
module.exports = { releaseSpec };
