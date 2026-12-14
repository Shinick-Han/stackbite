'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { owned } = require('./fixtures');

for (const debug of [false, true]) {
  test('launcher reports cleanup debt once and preserves the primary failure (debug ' + debug + ')', async t => {
    const { area, environment } = await owned(t, 'stackbite-launcher-debt-');
    const env = { ...environment, TEMP: area, TMP: area, TMPDIR: area };
    if (debug) env.STACKBITE_DEBUG = '1';
    const script = `
      require('../lib/download').download = async function failDownload() {
        throw Object.assign(new Error('fixture download failed'), { code: 'PRIMARY_DOWNLOAD' });
      };
      require('node:fs/promises').rm = async () => {
        throw Object.assign(new Error('fixture cleanup failed'), { code: 'EBUSY' });
      };
      require('../bin/stackbite.js');
    `;
    const result = spawnSync(process.execPath, ['-e', script, 'stackbite', 'setup'],
      { cwd: __dirname, env, encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    const lines = result.stderr.trimEnd().split(/\r?\n/);
    const [stage] = await fs.readdir(area).then(names => names.filter(name => name.startsWith('stackbite-npm-')));
    assert.ok(stage, result.stderr);
    assert.deepEqual(lines.slice(0, 4), [
      'Stackbite: Downloading pinned runtime...',
      'Stackbite: staging cleanup did not finish (EBUSY); left in place: ' + path.join(area, stage),
      'Stackbite: that leftover is separate from the error reported below and did not cause it.',
      'Stackbite: fixture download failed [PRIMARY_DOWNLOAD]'
    ]);
    if (debug) {
      assert.equal(lines[4], 'Error: fixture download failed');
      assert.match(lines[5], /^    at failDownload /);
      assert.ok(lines.slice(5).every(line => line.startsWith('    at ')));
    } else assert.equal(lines.length, 4);
  });
}

for (const shell of ['powershell.exe', 'pwsh']) {
  test(shell + ' creates a protected bootstrap directory for the current user only', { skip: process.platform !== 'win32' }, async t => {
    const root = path.resolve(__dirname, '../../..');
    const sourcePath = existsSync(path.join(root, 'install.ps1'))
      ? path.join(root, 'install.ps1')
      : path.join(root, 'packaging/windows/bootstrap.ps1.in');
    const template = await fs.readFile(sourcePath, 'utf8');
    const block = template.match(/^\$temp = Join-Path[\s\S]*?(?=^try \{)/m);
    assert.ok(block);
    const script = `
      $ErrorActionPreference = 'Stop'
      ${block[0]}
      try {
        $actual = [Security.AccessControl.DirectorySecurity]::new($temp, 'Access')
        $rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        if (-not $actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or
            $rules[0].IdentityReference -ne [Security.Principal.WindowsIdentity]::GetCurrent().User -or
            $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') {
            throw "Unexpected directory ACL: $($actual.Sddl)"
        }
        $PSVersionTable.PSVersion.ToString()
      } finally { [IO.Directory]::Delete($temp) }
    `;
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    if (shell === 'pwsh' && result.error?.code === 'ENOENT') return t.skip('pwsh is unavailable');
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, shell === 'pwsh' ? /^(?:[7-9]|\d{2,})\./ : /^5\.1\./);
  });
}
