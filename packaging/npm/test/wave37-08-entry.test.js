'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { fixture, digest } = require('./fixtures');
const { validatePayload, releaseSpec, main } = require('./fixtures').bootstrap;

async function payload(t, platform, mode, arch = platform === 'darwin' ? 'arm64' : 'x64') {
  const entry = 'stackbite-launcher' + (platform === 'win32' ? '.exe' : '');
  const image = platform === 'win32' ? Buffer.from('MZ inert entry') : platform === 'darwin'
    ? Buffer.from(arch === 'x64' ? 'cffaedfe070000010000000002000000' : 'cffaedfe0c0000010000000002000000', 'hex') : Buffer.from('\x7fELFinert entry');
  const base = fixture(platform, {}, {}, arch);
  const info = { product: 'Stackbite', binary: 'stackbite-launcher', version: base.manifest.version,
    commit: base.manifest.commit, target: { 'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc', 'linux-x64': 'x86_64-unknown-linux-gnu', 'linux-arm64': 'aarch64-unknown-linux-gnu', 'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin' }[`${platform}-${arch}`], protocol: 1 };
  if (mode === 'identity') info.commit = 'b'.repeat(40);
  const manifest = { ...info, schema:'stackbite-rust-terminal-build-v1',
    binaries:{'stackbite-launcher':{path:entry,sha256:digest(image),build_info:info}},
    artifacts:{[entry]:{sha256:digest(image),size:image.length,kind:'binary'}} };
  const files = mode === 'old' ? {} : { [entry]: mode === 'magic' ? Buffer.from('invalid image') : image,
    'manifest.json': Buffer.from(JSON.stringify(manifest)) };
  const value = fixture(platform, {}, files, arch), root = await fs.mkdtemp(path.join(os.tmpdir(),'s37-entry-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  for (const [name, bytes] of Object.entries(value.files)) {
    const target = path.join(root,name); await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,bytes,{mode:0o755});
  }
  return { root, value, spec:releaseSpec(value.manifest,platform,arch), entry };
}
for (const platform of ['win32','linux','darwin']) {
  test(`public ${platform} entry selects its platform target and verifies the bundled launcher`,async t=>{
    const p=await payload(t,platform,'native');
    const selected = platform === 'win32' ? 'stackbite.exe' : p.entry;
    assert.equal(await validatePayload(p.root,p.spec),path.join(p.root,selected));
    assert.ok((await fs.stat(path.join(p.root,platform==='win32'?'stackbite.exe':'stackbite'))).isFile());
    await fs.appendFile(path.join(p.root,p.entry),'tamper');
    await assert.rejects(validatePayload(p.root,p.spec),/SHA-256 mismatch/);
  });
  test(`public ${platform} entry refuses a tampered engine`,async t=>{
    const p=await payload(t,platform,'native');
    await fs.appendFile(path.join(p.root,p.value.image),'tamper');
    await assert.rejects(validatePayload(p.root,p.spec),/SHA-256 mismatch/);
  });
  test(`old ${platform} bundle keeps original engine entry`,async t=>{
    const p=await payload(t,platform,'old');
    assert.equal(await validatePayload(p.root,p.spec),path.join(p.root,platform==='win32'?'stackbite.exe':'stackbite'));
  });
  for (const mode of ['identity','magic']) test(`present invalid ${platform} entry ${mode} refuses`,async t=>{
    const p=await payload(t,platform,mode);
    await assert.rejects(validatePayload(p.root,p.spec),/Native entry|native executable/);
  });
}

test('Windows npm final spawn uses the exact frozen engine once and preserves argv and exit status',async t=>{
  const p=await payload(t,'win32','native'), cache=path.join(p.root,'cache');
  const home=path.join(p.root,'local','Stackbite','app',p.spec.version+'-'+p.spec.commit.slice(0,12));
  await fs.mkdir(home,{recursive:true});
  for (const name of Object.keys(p.value.files)) {
    const target=path.join(home,name); await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,p.value.files[name]);
  }
  const argv=['--rooms','argument with spaces','$() ; &'], calls=[];
  const result=await main(argv,{manifest:p.value.manifest,platform:'win32',arch:'x64',cache,
    environment:{USERPROFILE:path.join(p.root,'profile'),LOCALAPPDATA:path.join(p.root,'local')},
    publishImpl:async()=>{},downloadImpl:()=>assert.fail('cached runtime must not download'),
    spawnImpl(executable,args,options) {
      calls.push({executable,args,options});
      const child=new EventEmitter(); queueMicrotask(()=>child.emit('exit',7,null)); return child;
    }});
  assert.deepEqual(result,{code:7,signal:null}); assert.equal(calls.length,1);
  assert.equal(calls[0].executable,path.join(home,'stackbite.exe'));
  assert.deepEqual(calls[0].args,argv); assert.equal(calls[0].options.shell,false);
  assert.equal(calls[0].options.env.STACKBITE_HOME,home);
  assert.equal(Object.hasOwn(calls[0].options.env,'STACKBITE_FRONTEND'),false);
  assert.equal(Object.hasOwn(calls[0].options.env,'STACKBITE_TERMINAL_OWNER'),false);
});

test('Intel Mac bundled public entry requires x86_64 build identity and Mach-O', async t => {
  const p = await payload(t, 'darwin', 'native', 'x64');
  assert.equal(await validatePayload(p.root, p.spec), path.join(p.root, p.entry));
  const bad = await payload(t, 'darwin', 'identity', 'x64');
  await assert.rejects(validatePayload(bad.root, bad.spec), /Native entry/);
});

for (const platform of ['win32', 'linux']) {
  test(`ARM64 ${platform} bundled public entry requires aarch64 build identity`, async t => {
    const p = await payload(t, platform, 'native', 'arm64');
    const selected = platform === 'win32' ? 'stackbite.exe' : p.entry;
    assert.equal(await validatePayload(p.root, p.spec), path.join(p.root, selected));
    const bad = await payload(t, platform, 'identity', 'arm64');
    await assert.rejects(validatePayload(bad.root, bad.spec), /Native entry/);
  });
}
