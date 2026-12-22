'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { main } = require('./fixtures').bootstrap;
const { fixture, publishFixture, zipExtract, snapshot } = require('./fixtures');

const arch = platform => platform === 'darwin' ? 'arm64' : 'x64';
const REASON = 'Release file SHA-256 mismatch: runtime/owned.txt';

async function damaged(t, platform, { damage = true } = {}) {
  const area = await fs.mkdtemp(path.join(os.tmpdir(), 'stackbite-damaged-'));
  t.after(() => fs.rm(area, { recursive: true, force: true }));
  const home = path.join(area, 'home');
  const environment = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(area, 'local'),
    XDG_DATA_HOME: path.join(area, 'data'), XDG_CACHE_HOME: path.join(area, 'cache-home') };
  const root = platform === 'win32' ? path.join(environment.LOCALAPPDATA, 'Stackbite') : path.join(environment.XDG_DATA_HOME, 'stackbite');
  const sample = fixture(platform), cache = path.join(area, 'cache');
  const base = { manifest: sample.manifest, platform, arch: arch(platform), glibcVersionRuntime: '2.28', environment, cache,
    publishImpl: publishFixture, progress: () => {}, ...(platform === 'win32' ? { extractImpl: zipExtract() } : {}) };
  await main(['setup'], { ...base, downloadImpl: (_, archive) => fs.writeFile(archive, sample.bytes),
    spawnImpl: () => assert.fail('setup started the runtime') });
  const [name] = await fs.readdir(path.join(root, 'app'));
  const target = path.join(root, 'app', name), member = path.join(target, 'runtime', 'owned.txt');
  if (damage) await fs.writeFile(member, Buffer.alloc((await fs.stat(member)).size, 65));
  return { area, environment, root, sample, base, target, member, journal: path.join(root, '.stackbite-uninstall.json') };
}

function run(fixed, overrides = {}) {
  const stages = [], calls = [], out = [], err = [];
  const value = { ...fixed.base, stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) },
    async downloadImpl(spec, archive) { stages.push(path.dirname(archive)); await fs.writeFile(archive, fixed.sample.bytes); },
    spawnImpl(executable, args, spawnOptions) {
      calls.push({ executable, args, environment: spawnOptions.env });
      const child = new EventEmitter();
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    }, ...overrides };
  return { value, stages, calls, out, err };
}
const inert = fixed => run(fixed, { downloadImpl: () => assert.fail('a runtime was downloaded'),
  spawnImpl: () => assert.fail('a runtime was executed') });

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`${platform}: --help and --version answer from the pin when the published runtime is damaged`, async t => {
    const fixed = await damaged(t, platform), before = await snapshot(fixed.area);
    for (const argv of [['--version'], ['--help'], ['-h']]) {
      const attempt = inert(fixed);
      assert.deepEqual(await main(argv, attempt.value), { code: 1, signal: null });
      const stdout = attempt.out.join(''), stderr = attempt.err.join('');
      if (argv[0] === '--version') assert.equal(stdout, `Stackbite ${fixed.sample.manifest.version} (${fixed.sample.manifest.commit})\n`);
      else assert.match(stdout, /^usage: stackbite \[--help \| --version\] \| stackbite setup \[--check\] \| stackbite uninstall/);
      assert.ok(stderr.includes(`runtime failed verification (${REASON}) and was not run`), stderr);
      for (const command of ['stackbite uninstall --keep-data', 'stackbite setup', 'stackbite uninstall --preview',
        `npm install --global stackbite@${fixed.sample.manifest.version}`]) assert.ok(stderr.includes(command), command);
    }
    assert.deepEqual(await snapshot(fixed.area), before);
  });

  test(`${platform}: removal of a damaged runtime runs the original argv in a private verified copy`, async t => {
    const fixed = await damaged(t, platform), before = await snapshot(fixed.area);
    for (const argv of [['uninstall'], ['uninstall', '--apply'], ['uninstall', '--all', '--apply'], ['delete', '--keep-data'],
      ['uninstall', '--preview']]) {
      const seen = [];
      const attempt = run(fixed, {
        spawnImpl(executable, args, spawnOptions) {
          attempt.calls.push({ executable, args, environment: spawnOptions.env });
          seen.push(fs.readFile(executable));
          const child = new EventEmitter();
          setImmediate(() => child.emit('exit', 2, null));
          return child;
        } });
      assert.deepEqual(await main(argv, attempt.value), { code: 2, signal: null }, argv.join(' '));
      assert.equal(attempt.stages.length, 1);
      assert.equal(attempt.calls.length, 1);
      const [call] = attempt.calls, [stage] = attempt.stages;
      assert.deepEqual(call.args, argv);
      assert.equal(path.dirname(stage), path.resolve(os.tmpdir()));
      assert.equal(call.environment.STACKBITE_HOME, path.join(stage, 'extract', fixed.sample.root));
      assert.equal(call.executable, path.join(call.environment.STACKBITE_HOME, fixed.sample.image));
      assert.deepEqual(await seen[0], fixed.sample.files[fixed.sample.image]);
      assert.equal(call.environment.STACKBITE_NPM_REGISTRATION, undefined);
      assert.equal(call.environment.STACKBITE_INSTALL_BASELINE, undefined);
      assert.match(attempt.err.join(''), /failed verification \(Release file SHA-256 mismatch: runtime\/owned\.txt\) and is not run/);
      await assert.rejects(fs.lstat(stage), { code: 'ENOENT' });
    }
    assert.deepEqual(await snapshot(fixed.area), before);
  });
}

test('uninstall --help answers from the pin without obtaining or running a runtime', async t => {
  const fixed = await damaged(t, 'win32'), before = await snapshot(fixed.area);
  for (const argv of [['uninstall', '--help'], ['uninstall', '-h'], ['delete', '--help']]) {
    const attempt = inert(fixed);
    assert.deepEqual(await main(argv, attempt.value), { code: 1, signal: null });
    assert.match(attempt.out.join(''), new RegExp(`^usage: stackbite ${argv[0]} \\[-h\\] \\[--keep-data \\| --all\\] \\[--preview\\]`));
    assert.ok(attempt.err.join('').includes(REASON));
  }
  assert.deepEqual(await snapshot(fixed.area), before);
});

test('other commands keep the validation error and gain the repair commands; nothing is downloaded or run', async t => {
  const fixed = await damaged(t, 'linux'), before = await snapshot(fixed.area);
  for (const argv of [['setup'], ['setup', '--check'], ['--status'], [], ['uninstall', '--bogus'], ['uninstall', '--preview', '--all']]) {
    await assert.rejects(main(argv, inert(fixed).value), error => {
      assert.ok(error.message.startsWith(REASON + '\n'), error.message);
      assert.match(error.message, /Repair: run stackbite uninstall --keep-data/);
      assert.equal(error.code, 'STACKBITE_RUNTIME_DAMAGED');
      return true;
    }, argv.join(' '));
  }
  assert.deepEqual(await snapshot(fixed.area), before);
});

test('an intact published runtime is unaffected: help runs the runtime and removal obtains nothing', async t => {
  const fixed = await damaged(t, 'linux', { damage: false });
  for (const argv of [['--help'], ['uninstall', '--preview']]) {
    const attempt = run(fixed, { downloadImpl: () => assert.fail('an intact runtime was downloaded again') });
    assert.deepEqual(await main(argv, attempt.value), { code: 0, signal: null });
    assert.equal(attempt.calls[0].executable, path.join(fixed.target, fixed.sample.image));
    assert.deepEqual(attempt.out, []);
  }
});

test('an image that is not this pin is not treated as a damaged installation', async t => {
  const fixed = await damaged(t, 'linux');
  await fs.writeFile(path.join(fixed.target, 'SHA256SUMS.json'), '{"planted":"payload"}');
  const before = await snapshot(fixed.area);
  for (const argv of [['uninstall'], ['uninstall', '--help']]) {
    await assert.rejects(main(argv, inert(fixed).value), /not cached/);
  }
  assert.deepEqual(await snapshot(fixed.area), before);
});

test('a linked runtime root is refused as before', async t => {
  const fixed = await damaged(t, 'linux'), app = path.join(fixed.root, 'app'), moved = path.join(fixed.area, 'moved-app');
  await fs.rename(app, moved);
  await fs.symlink(moved, app, process.platform === 'win32' ? 'junction' : 'dir');
  for (const argv of [['uninstall'], ['--help']]) {
    await assert.rejects(main(argv, inert(fixed).value), /link or non-directory/);
  }
});

test('a copy that cannot be prepared runs nothing, removes nothing and leaves no stage', async t => {
  const fixed = await damaged(t, 'linux'), before = await snapshot(fixed.area);
  const failures = {
    offline: { downloadImpl(spec, archive) { failures.offline.stage = path.dirname(archive); throw new Error('Download failed'); } },
    tampered: { async downloadImpl(spec, archive) {
      failures.tampered.stage = path.dirname(archive);
      await fs.writeFile(archive, Buffer.concat([fixed.sample.bytes.subarray(0, -1), Buffer.from([fixed.sample.bytes.at(-1) ^ 1])]));
    } }
  };
  for (const [name, failure] of Object.entries(failures)) {
    const attempt = run(fixed, { downloadImpl: failure.downloadImpl, spawnImpl: () => assert.fail('executed without a verified copy') });
    await assert.rejects(main(['uninstall'], attempt.value), error => {
      assert.ok(error.message.startsWith(REASON + '\n'), error.message);
      assert.match(error.message, /could not be prepared \(.+\)\. Nothing was run or removed\. Retry/);
      return true;
    }, name);
    await assert.rejects(fs.lstat(failure.stage), { code: 'ENOENT' }, name);
  }
  assert.deepEqual(await snapshot(fixed.area), before);
});

test('an installation that changes while the copy is staged is not removed by it', async t => {
  const fixed = await damaged(t, 'linux');
  const changes = {
    repaired: () => fs.writeFile(fixed.member, fixed.sample.files['runtime/owned.txt']),
    'damaged elsewhere': async () => {
      await fs.writeFile(fixed.member, fixed.sample.files['runtime/owned.txt']);
      await fs.writeFile(path.join(fixed.target, fixed.sample.image), '\x7fELFreplaced engine');
    }
  };
  for (const [name, change] of Object.entries(changes)) {
    await fs.writeFile(fixed.member, Buffer.alloc(fixed.sample.files['runtime/owned.txt'].length, 65));
    await fs.writeFile(path.join(fixed.target, fixed.sample.image), fixed.sample.files[fixed.sample.image]);
    const attempt = run(fixed, {
      async downloadImpl(spec, archive) { attempt.stages.push(path.dirname(archive)); await change(); await fs.writeFile(archive, fixed.sample.bytes); },
      spawnImpl: () => assert.fail('a changed installation was removed') });
    await assert.rejects(main(['uninstall'], attempt.value), /changed while staging its runtime; nothing was run/, name);
    await assert.rejects(fs.lstat(attempt.stages[0]), { code: 'ENOENT' }, name);
  }
});

for (const platform of ['win32', 'linux']) {
  test(`${platform}: a helper handed the removal keeps the private copy; a finished or installed-image handoff does not`, async t => {
    const fixed = await damaged(t, platform);
    const record = { schema: 'stackbite.uninstall.v1', request_id: 'damaged-request', phase: 'stopped', accepted: true };
    const cases = [
      { name: 'waiting helper', keep: true, write: executable => ({ ...record, parent_resume: { state: 'waiting', runtime: { path: executable } } }) },
      { name: 'finalized', keep: false, write: null },
      { name: 'installed image', keep: false, write: () => ({ ...record,
        parent_resume: { state: 'waiting', runtime: { path: path.join(fixed.target, fixed.sample.image) } } }) },
      { name: 'unreadable journal', keep: true, write: () => 'not json' }
    ];
    for (const item of cases) {
      const attempt = run(fixed, {
        spawnImpl(executable, args, spawnOptions) {
          attempt.calls.push({ executable, args, environment: spawnOptions.env });
          const child = new EventEmitter();
          setImmediate(async () => {
            if (item.write) {
              const value = item.write(executable);
              await fs.writeFile(fixed.journal, typeof value === 'string' ? value : JSON.stringify(value));
            }
            child.emit('exit', item.keep ? 2 : 0, null);
          });
          return child;
        } });
      assert.deepEqual(await main(['uninstall'], attempt.value), { code: item.keep ? 2 : 0, signal: null }, item.name);
      const [stage] = attempt.stages;
      if (item.keep) {
        t.after(() => fs.rm(stage, { recursive: true, force: true }));
        assert.deepEqual(await fs.readFile(attempt.calls[0].executable), fixed.sample.files[fixed.sample.image], item.name);
      } else await assert.rejects(fs.lstat(stage), { code: 'ENOENT' }, item.name);
      await fs.rm(fixed.journal, { force: true });
    }
  });
}

test('an accepted journal with its verified capsule still resumes without obtaining a runtime', async t => {
  const fixed = await damaged(t, 'linux');
  const helper = fixed.journal.replace(/\.json$/, '.sh'), capsule = fixed.journal.replace(/\.json$/, '.cleanup');
  await fs.writeFile(helper, '#!/bin/sh\n'); await fs.writeFile(capsule, 'capsule');
  const sha = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');
  await fs.writeFile(fixed.journal, JSON.stringify({ schema: 'stackbite.uninstall.v1', accepted: true, processes_settled: true,
    request_id: 'damaged-request', install_identity: { root: fixed.root }, recovery_command: ['sh', helper],
    helper_files: [{ path: helper, sha256: await sha(helper) }, { path: capsule, sha256: await sha(capsule) }] }));
  const attempt = run(fixed, { downloadImpl: () => assert.fail('the capsule route downloaded a runtime') });
  assert.deepEqual(await main(['uninstall'], attempt.value), { code: 0, signal: null });
  assert.deepEqual([attempt.calls[0].executable, attempt.calls[0].args], [capsule,
    ['--internal-uninstall-finalize', fixed.journal, 'damaged-request']]);
});

const expectation = call => call.environment.STACKBITE_UNINSTALL_EXPECTED;

test('the native removal is told which journal npm saw, by an installed and by a private runtime', async t => {
  for (const damage of [false, true]) {
    const fixed = await damaged(t, 'linux', { damage });
    fixed.base.environment = { ...fixed.environment, STACKBITE_UNINSTALL_EXPECTED: '{"pending":true}' };
    const told = async argv => {
      const attempt = run(fixed);
      await main(argv, attempt.value);
      return expectation(attempt.calls[0]);
    };
    assert.equal(await told(['uninstall', '--preview']), undefined);
    assert.deepEqual(JSON.parse(await told(['uninstall'])), { pending: false });
    const saved = { schema: 'stackbite.uninstall.v1', request_id: 'seen', phase: 'stopped' };
    await fs.writeFile(fixed.journal, JSON.stringify(saved));
    assert.deepEqual(JSON.parse(await told(['uninstall'])), { request_id: 'seen', incarnation: null, state: null, remove_data: null });
    await fs.writeFile(fixed.journal, JSON.stringify({ ...saved, state: '/state', remove_data: false, install_identity: { incarnation: 'c'.repeat(32) } }));
    assert.deepEqual(JSON.parse(await told(['uninstall'])), { request_id: 'seen', incarnation: 'c'.repeat(32), state: '/state', remove_data: false });
    await fs.writeFile(fixed.journal, 'not json');
    await assert.rejects(main(['uninstall'], inert(fixed).value), SyntaxError);
  }
});

test('a removal that appears while the private copy is staged is not continued by it', async t => {
  const fixed = await damaged(t, 'linux');
  const attempt = run(fixed, {
    async downloadImpl(spec, archive) {
      await fs.writeFile(fixed.journal, JSON.stringify({ schema: 'stackbite.uninstall.v1', request_id: 'appeared' }));
      await fs.writeFile(archive, fixed.sample.bytes);
    }, spawnImpl: () => assert.fail('another removal was continued') });
  await assert.rejects(main(['uninstall'], attempt.value), /removal changed while staging its runtime; nothing was run/);
});
