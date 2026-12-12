[CmdletBinding()]
param([switch]$NoRun, [switch]$NoPathUpdate)
$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    throw 'Stackbite installation requires FullLanguage; contact your administrator about the active PowerShell policy.'
}
$version = '0.9.5'
$commit = 'da067510653c0f0439190250366ecb884d910e69'
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($arch -eq 'ARM64') {
    $url = 'https://github.com/Shinick-Han/stackbite/releases/download/v0.9.5/stackbite-0.9.5-windows-arm64-da067510653c.zip'
    $expected = '2563a6e427e76ba4eb71f009aebf0812da3e5e1fe0f3a873fda1dcb53b8c9f9b'
    $root = 'stackbite-0.9.5-windows-arm64-da067510653c'
} elseif ($arch -eq 'AMD64') {
    $url = 'https://github.com/Shinick-Han/stackbite/releases/download/v0.9.5/stackbite-0.9.5-windows-x64-da067510653c.zip'
    $expected = '92516423b8ac8066f6375976869f93119c6ec13a75a35ae8fbf8e32c8580914f'
    $root = 'stackbite-0.9.5-windows-x64-da067510653c'
} else {
    throw "Stackbite supports Windows x64 and ARM64 (found $arch)."
}
if (-not $url) { throw 'This installer has no reviewed release pin for this architecture.' }
if ($expected -notmatch '^[0-9a-fA-F]{64}$' -or $commit -notmatch '^[0-9a-fA-F]{40}$' -or
    $root -notmatch '^[a-zA-Z0-9._-]+$') { throw 'Invalid bootstrap release identity' }

# An unpredictable, access-restricted directory belongs to this invocation only.
$temp = Join-Path ([IO.Path]::GetTempPath()) ('stackbite-bootstrap-' + [Guid]::NewGuid().ToString('N'))
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
[IO.Directory]::CreateDirectory($temp, $acl) | Out-Null
try {
    $zip = Join-Path $temp 'release.zip'
    Write-Host "Downloading Stackbite $version..."
    $client = New-Object Net.WebClient
    try { $client.DownloadFile($url, $zip) } finally { $client.Dispose() }
    $hash = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($zip)
    try { $actual = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') }
    finally { $stream.Dispose(); $hash.Dispose() }
    if ($actual -ne $expected) { throw 'Downloaded archive checksum mismatch' }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName
            $parts = $name.Split('/')
            $mode = ($entry.ExternalAttributes -shr 16) -band 0xF000
            $directory = $name.EndsWith('/')
            if ($name.Contains('\') -or $parts[0] -cne $root -or $parts.Count -lt 2 -or
                ($mode -ne 0 -and $mode -ne 0x8000 -and $mode -ne 0x4000) -or
                (($entry.ExternalAttributes -band 0x400) -ne 0) -or
                ($directory -and $mode -eq 0x8000) -or (-not $directory -and $mode -eq 0x4000)) {
                throw "Unsafe archive member: $name"
            }
            for ($i = 0; $i -lt $parts.Count; $i++) {
                $part = $parts[$i]
                if ($directory -and $i -eq $parts.Count - 1 -and $part -eq '') { continue }
                if ($part -eq '' -or $part -eq '.' -or $part -eq '..' -or $part -match '[:*?"<>|\x00-\x1f]' -or
                    $part.EndsWith('.') -or $part.EndsWith(' ') -or $part -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)') {
                    throw "Unsafe archive member: $name"
                }
            }
            if (-not $seen.Add($name.TrimEnd('/'))) { throw "Duplicate archive member: $name" }
        }
        [IO.Compression.ZipFileExtensions]::ExtractToDirectory($archive, $temp)
    } finally { $archive.Dispose() }
    $bootstrapBundle = Join-Path $temp $root
    $metadata = Get-Content -LiteralPath (Join-Path $bootstrapBundle 'portable.json') -Raw | ConvertFrom-Json
    if ($metadata.version -cne $version -or $metadata.commit -cne $commit) { throw 'Archive release identity mismatch' }
    $installer = Get-Content -LiteralPath (Join-Path $bootstrapBundle 'install.ps1') -Raw
    # The verified frozen installer uses PSScriptRoot once. Supply the verified
    # extraction directory when compiling it as a scriptblock in this process.
    if (([regex]::Matches($installer, '\$PSScriptRoot\b')).Count -ne 1) { throw 'Unexpected installer context' }
    $installer = $installer.Replace('$PSScriptRoot', '$bootstrapBundle')
    Write-Host 'Installing verified release...'
    $installBlock = [ScriptBlock]::Create($installer)
    & $installBlock -AddToPath:(-not $NoPathUpdate)
    if (-not $NoRun -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
        $exe = Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'Stackbite\app') ($version + '-' + $commit.Substring(0, 12))) 'stackbite.exe'
        & $exe
        if ($LASTEXITCODE -ne 0) { throw "Stackbite exited with code $LASTEXITCODE" }
    }
} finally {
    if ([IO.Directory]::Exists($temp)) { [IO.Directory]::Delete($temp, $true) }
}
