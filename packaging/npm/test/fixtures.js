'use strict';
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { gzipSync, deflateRawSync } = require('node:zlib');
const COMMIT = 'a'.repeat(40);
const VERSION = require('../../../package.json').version;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const HOSTS = { 'win32-x64': 'windows-x64', 'win32-arm64': 'windows-arm64', 'linux-x64': 'linux-x86_64', 'linux-arm64': 'linux-arm64', 'darwin-x64': 'macos-x86_64', 'darwin-arm64': 'macos-arm64' };
// Fixture releases are signed by a key made for this process; `bootstrap` below is the launcher anchored to it.
const testKey = generateKeyPairSync('ed25519');
const updatePublicKey = testKey.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
// Signs every pinned platform of a fixture manifest again, after a test changed what the signature covers.
function signPinned(manifest) {
  for (const [key, pinned] of Object.entries(manifest.platforms)) {
    pinned.signature = sign(null, Buffer.from('Stackbite portable update v1\n' + JSON.stringify({ commit: manifest.commit, platform: HOSTS[key],
      schema: 'stackbite-update-v1', sha256: pinned.sha256, version: manifest.version })), testKey.privateKey).toString('base64');
  }
  return manifest;
}
const launcher = require('../lib/bootstrap');
const bootstrap = { ...launcher,
  releaseSpec: (manifest, platform, arch, runtime = {}) => launcher.releaseSpec(manifest, platform, arch, { updatePublicKey, ...runtime }),
  // Without a fixture manifest the shipped release.json is read, and that one answers to the shipped anchor.
  main: (argv, options = {}) => launcher.main(argv, options.manifest ? { updatePublicKey, ...options } : options) };
function tar(records) {
  const blocks = [];
  for (const record of records) {
    const data = Buffer.from(record.data || '');
    const header = Buffer.alloc(512);
    header.write(record.name, 0, 100, 'utf8');
    const octal = (value, offset, length) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
    octal(record.mode || 0o644, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
    octal(data.length, 124, 12); octal(0, 136, 12);
    header.fill(32, 148, 156); header[156] = (record.type || '0').charCodeAt(0);
    if (record.link) header.write(record.link, 157, 100, 'utf8');
    header.write('ustar\0', 257, 6, 'ascii'); header.write('00', 263, 2, 'ascii');
    const checksum = header.reduce((sum, value) => sum + value, 0);
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(records) {
  const local = [], central = [];
  let offset = 0;
  for (const record of records) {
    const name = Buffer.from(record.name), data = Buffer.from(record.data || ''), crc = crc32(data);
    const method = record.method ?? 8, compressed = method === 8 ? deflateRawSync(data) : data;
    const expandedSize = record.declaredSize ?? data.length;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(expandedSize, 22); header.writeUInt16LE(name.length, 26);
    local.push(header, name, compressed);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0); directory.writeUInt16LE(0x0314, 4); directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(method, 10);
    directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(compressed.length, 20); directory.writeUInt32LE(expandedSize, 24); directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(((record.mode || 0o100644) << 16) >>> 0, 38); directory.writeUInt32LE(offset, 42);
    central.push(directory, name); offset += 30 + name.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(records.length, 8); end.writeUInt16LE(records.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
function fixture(platform = 'linux', changes = {}, extraFiles = {}, arch = platform === 'darwin' ? 'arm64' : 'x64') {
  const host = HOSTS[`${platform}-${arch}`];
  const root = `stackbite-${VERSION}-${host}-${COMMIT.slice(0, 12)}`;
  const asset = root + (platform === 'win32' ? '.zip' : '.tar.gz');
  const metadata = Buffer.from(JSON.stringify({ version: VERSION, commit: COMMIT, product: 'Stackbite', command: 'stackbite', platform: host, ...changes }));
  const image = platform === 'win32' ? 'stackbite.exe' : 'stackbite';
  const files = { 'portable.json': metadata, 'runtime/build-info.json': metadata,
    [image]: platform === 'win32' ? Buffer.from('MZfixture image') : platform === 'darwin' ? Buffer.from(arch === 'x64' ? 'cffaedfe070000010000000002000000' : 'cffaedfe0c0000010000000002000000', 'hex') : Buffer.from('\x7fELFfixture image'),
    'runtime/owned.txt': Buffer.from('fixed runtime fixture'), ...extraFiles };
  const hashes = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, digest(bytes)]));
  const manifestBytes = Buffer.from(JSON.stringify(hashes));
  files['SHA256SUMS.json'] = manifestBytes;
  if (platform !== 'win32') files.SHA256SUMS = Buffer.from(Object.entries(hashes).map(([name, value]) => `${value}  ${name}\n`).join(''));
  const records = Object.entries(files).map(([name, data]) => ({ name: root + '/' + name, data, mode: name === image ? 0o100755 : 0o100644 }));
  const bytes = platform === 'win32' ? zip(records) : gzipSync(tar(records));
  const pinned = { asset, url: `https://github.com/Shinick-Han/stackbite/releases/download/v${VERSION}/${asset}`, root,
    sha256: digest(bytes), size: bytes.length, manifestSha256: digest(manifestBytes), metadataSha256: digest(metadata) };
  const manifest = signPinned({ schema: 1, version: VERSION, commit: COMMIT, repository: 'Shinick-Han/stackbite', platforms: { [`${platform}-${arch}`]: pinned } });
  return { bytes, pinned, manifest, root, files, image };
}
async function safeDirectory(directory) {
  const fs = require('node:fs/promises'), path = require('node:path');
  const { exists } = require('../lib/common');
  const parent = path.dirname(directory);
  if (parent !== directory) await safeDirectory(parent);
  if (!await exists(directory)) {
    try { await fs.mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Cache directory contains a link or non-directory');
}
// Validation fixtures contain inert image bytes. The publication double
// places those bytes where the launcher can validate the resulting image.
async function publishFixture(payload, target, spec, { existing }) {
  const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
  const { exists, inside } = require('../lib/common');
  // Inert images may only land in a disposable area, never an installed root.
  if (!inside(path.resolve(os.tmpdir()), path.resolve(target))) throw new Error(`fixture publication outside the temporary area: ${target}`);
  if (existing || payload === target) return;
  await safeDirectory(path.dirname(target));
  // A download stage moves; an adopted previous-layout image is copied and stays.
  try {
    if (path.basename(path.dirname(payload)) === 'extract') await fs.rename(payload, target);
    else await fs.cp(payload, target, { recursive: true, errorOnExist: true, force: false });
  } catch (error) { if (!await exists(target)) throw error; }
}
// GNU tar cannot read ZIP; only Windows' native bsdtar can. This stands in for
// that one process on other hosts: it writes exactly the archive's members
// under the destination, creates nothing else and exits 1 on any other input.
function zipTarStandIn(executable, args) {
  const { EventEmitter } = require('node:events'), fs = require('node:fs'), path = require('node:path');
  const { inflateRawSync } = require('node:zlib');
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    let code = 0;
    try {
      const destination = path.resolve(args[args.indexOf('-C') + 1]);
      const bytes = fs.readFileSync(args[args.indexOf('-xf') + 1]);
      const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      let position = bytes.readUInt32LE(end + 16);
      for (let count = bytes.readUInt16LE(end + 10); count > 0; count--) {
        const nameSize = bytes.readUInt16LE(position + 28), local = bytes.readUInt32LE(position + 42);
        const name = bytes.toString('utf8', position + 46, position + 46 + nameSize);
        const target = path.resolve(destination, name);
        if (!target.startsWith(destination + path.sep)) throw new Error('member outside the destination');
        const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
        const data = bytes.subarray(start, start + bytes.readUInt32LE(position + 20));
        if (name.endsWith('/')) fs.mkdirSync(target, { recursive: true });
        else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, bytes.readUInt16LE(position + 10) === 8 ? inflateRawSync(data) : data, { flag: 'wx' });
        }
        position += 46 + nameSize + bytes.readUInt16LE(position + 30) + bytes.readUInt16LE(position + 32);
      }
    } catch { code = 1; }
    child.emit('close', code);
  });
  return child;
}
// extractImpl for a simulated Windows release. The package's own ZIP parsing
// and member validation always run; a Windows host also runs its native tar.
function zipExtract(host = process.platform) {
  const { extractArchive } = require('../lib/archive');
  if (host === 'win32') return extractArchive;
  return (archive, destination, spec) => extractArchive(archive, destination, spec, { spawnImpl: zipTarStandIn });
}
async function snapshot(directory) {
  const fs = require('node:fs/promises'), path = require('node:path');
  const out = {};
  async function walk(current) {
    for (const name of (await fs.readdir(current)).sort()) {
      const target = path.join(current, name), info = await fs.lstat(target);
      const relative = path.relative(directory, target).split(path.sep).join('/');
      if (info.isDirectory()) { out[relative + '/'] = true; await walk(target); }
      else out[relative] = createHash('sha256').update(await fs.readFile(target)).digest('hex');
    }
  }
  await walk(directory);
  return out;
}
async function area(t, prefix, leaves = {}) {
  const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const environment = {};
  for (const [key, leaf] of Object.entries({ HOME: 'home', USERPROFILE: 'home', LOCALAPPDATA: 'local',
    XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'states', XDG_CACHE_HOME: 'cache', ...leaves })) environment[key] = path.join(directory, leaf);
  const root = process.platform === 'win32' ? path.join(environment.LOCALAPPDATA, 'Stackbite') : path.join(environment.XDG_DATA_HOME, 'stackbite');
  return { directory, environment, root, app: path.join(root, 'app') };
}
async function installImage(value, home) {
  const fs = require('node:fs/promises'), path = require('node:path');
  for (const [name, bytes] of Object.entries(value.files)) {
    await fs.mkdir(path.dirname(path.join(home, name)), { recursive: true });
    await fs.writeFile(path.join(home, name), bytes, { mode: name === value.image ? 0o755 : 0o644 });
  }
  return home;
}
async function writeLocator(root, home, state, id, extra = {}) {
  const fs = require('node:fs/promises'), path = require('node:path');
  await fs.mkdir(root, { recursive: true });
  const file = path.join(root, 'default-install.json');
  await fs.writeFile(file, JSON.stringify({ home, state, installation_id: id, ...extra }));
  return file;
}
async function owned(t, prefix) {
  const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
  const area = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) if (['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT'].includes(key.toUpperCase())) environment[key] = value;
  for (const [key, name] of Object.entries({ HOME: 'home', USERPROFILE: 'home', LOCALAPPDATA: 'local', APPDATA: 'config',
    XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'states', XDG_CACHE_HOME: 'cache', STACKBITE_STATE_DIR: 'state' })) environment[key] = path.join(area, name);
  const root = path.join(area, process.platform === 'win32' ? 'local/Stackbite' : 'data/stackbite');
  const cache = process.platform === 'win32' ? path.join(root, 'cache') : path.join(area, 'cache/stackbite');
  const value = fixture(process.platform, {}, { [process.platform === 'win32' ? 'install.ps1' : 'install.sh']: Buffer.from('# inert installer') }, process.arch);
  return { area, environment, root, cache, app: path.join(root, 'app'), value };
}
module.exports = { bootstrap, signPinned, updatePublicKey, COMMIT, digest, tar, zip, fixture, publishFixture, zipTarStandIn, zipExtract, snapshot, area, installImage, writeLocator, owned };
