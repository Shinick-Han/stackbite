'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { version, commit, platforms } = require('../release.json');

const root = path.resolve(__dirname, '../../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8').replaceAll('\r\n', '\n');
const posix = {
  'Darwin:arm64': 'darwin-arm64', 'Darwin:x86_64': 'darwin-x64',
  'Linux:x86_64': 'linux-x64', 'Linux:aarch64|Linux:arm64': 'linux-arm64'
};
const windows = { ARM64: 'win32-arm64', AMD64: 'win32-x64' };

function checkBranches(matches, branches) {
  const actual = Array.from(matches, ([, branch, url, expected, folder]) => [branch, [url, expected, folder]]);
  assert.equal(actual.length, Object.keys(branches).length);
  const pins = Object.fromEntries(actual);
  for (const [branch, key] of Object.entries(branches)) {
    const item = platforms[key];
    assert.deepEqual(pins[branch], [item.url, item.sha256, item.root], key);
  }
}

function checkPins(sh, ps) {
  assert.deepEqual(sh.match(/^# StackBite (\S+), source commit (\w+)\.$/m)?.slice(1), [version, commit]);
  assert.deepEqual(ps.match(/^\$version = '([^']+)'\n\$commit = '([^']+)'$/m)?.slice(1), [version, commit]);
  checkBranches(sh.matchAll(/^ +(\S+)\) url='([^']+)'; expected='([^']+)'; root='([^']+)';/gm), posix);
  const branch = /^(?:if|} elseif) \(\$arch -eq '(\w+)'\) \{\s+\$url = '([^']+)'\s+\$expected = '([^']+)'\s+\$root = '([^']+)'(?=\s+})/gm;
  checkBranches(ps.matchAll(branch), windows);
}

test('installer branches select exactly the pinned archives for their architecture', () => {
  let sh, ps;
  if (['install.sh', 'install.ps1'].some(name => fs.existsSync(path.join(root, name)))) {
    sh = read('install.sh');
    ps = read('install.ps1');
  } else {
    // Source checkouts carry templates. Exercise the parser with synthetic installers.
    const fields = { VERSION: version, COMMIT: commit };
    const prefixes = { MAC: 'darwin-arm64', MAC_X64: 'darwin-x64', LINUX: 'linux-x64',
      LINUX_ARM64: 'linux-arm64', WIN: 'win32-x64', WIN_ARM64: 'win32-arm64' };
    for (const [prefix, key] of Object.entries(prefixes)) {
      fields[prefix + '_URL'] = platforms[key].url;
      fields[prefix + '_SHA256'] = platforms[key].sha256;
      fields[prefix + '_ROOT'] = platforms[key].root;
    }
    const render = name => read(name).replace(/@(\w+)@/g, (_, key) => fields[key]);
    sh = render('packaging/posix/bootstrap.sh.in');
    ps = render('packaging/windows/bootstrap.ps1.in');
  }
  checkPins(sh, ps);
  const swapped = ps.replace(/'ARM64'|'AMD64'/g, arch => arch === "'ARM64'" ? "'AMD64'" : "'ARM64'");
  assert.throws(() => checkPins(sh, swapped), /win32-arm64/);
});
