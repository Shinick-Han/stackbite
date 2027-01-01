[CmdletBinding()]
param([switch]$NoRun, [switch]$NoPathUpdate)
$ErrorActionPreference = 'Stop'
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    throw 'Stackbite installation requires FullLanguage; contact your administrator about the active PowerShell policy.'
}
$version = '0.13.13'
$commit = '07a69d54fe25d4abf76492ed82f1283998ef02e9'
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($arch -eq 'ARM64') {
    $url = 'https://github.com/Shinick-Han/stackbite/releases/download/v0.13.13/stackbite-0.13.13-windows-arm64-07a69d54fe25.zip'
    $expected = 'ec548cdc97ec97d1c8e13f9db59525ed4cd15b57b9d8ae03d584a0fcc9b0e694'
    $root = 'stackbite-0.13.13-windows-arm64-07a69d54fe25'
} elseif ($arch -eq 'AMD64') {
    $url = 'https://github.com/Shinick-Han/stackbite/releases/download/v0.13.13/stackbite-0.13.13-windows-x64-07a69d54fe25.zip'
    $expected = '055b50e82c1dcac1c0b35524453b2ce9a31b77bb3401bc96add653070c6a35f5'
    $root = 'stackbite-0.13.13-windows-x64-07a69d54fe25'
} else {
    throw "Stackbite supports Windows x64 and ARM64 (found $arch)."
}
if (-not $url) { throw 'This installer has no reviewed release pin for this architecture.' }
if ($expected -notmatch '^[0-9a-fA-F]{64}$' -or $commit -notmatch '^[0-9a-fA-F]{40}$' -or
    $root -notmatch '^[a-zA-Z0-9._-]+$') { throw 'Invalid bootstrap release identity' }

function Write-StackbitePathWarning([string]$Bin, [string]$ProcessPath, [string]$NewTerminalPath) {
    $launcher = Join-Path $Bin 'stackbite.cmd'
    if (Test-Path -LiteralPath (Join-Path $Bin 'stackbite.exe')) { $launcher = Join-Path $Bin 'stackbite-portable.cmd' }
    $shadows = [ordered]@{}
    $saved = $env:Path
    try {
        foreach ($scope in @(@('this terminal', $ProcessPath), @('new terminals', $NewTerminalPath))) {
            $env:Path = $scope[1]
            $found = Get-Command stackbite -CommandType Application, ExternalScript -ErrorAction SilentlyContinue |
                Select-Object -First 1 | ForEach-Object { [IO.Path]::GetFullPath($_.Path) }
            if ($found -and $found -ne $launcher) { $shadows[$found] += @($scope[0]) }
        }
    } finally { $env:Path = $saved }
    foreach ($shadow in $shadows.Keys) {
        $text = try {
            $item = Get-Item -LiteralPath $shadow
            if ($item.Extension -match '^\.(cmd|ps1)$' -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
                $item.Length -le 8192) { [IO.File]::ReadAllText($shadow) }
        } catch { }
        $advice = if ("$shadow`n$text" -match '(^|[^\w.-])node_modules[\\/]stackbite[\\/]') {
            'That copy was installed by npm. Remove it with: npm uninstall -g stackbite'
        } elseif ((Split-Path -Parent $shadow) -eq $Bin) {
            "Run $([IO.Path]::GetFileNameWithoutExtension($launcher)) to use this installation."
        } else { "Move $Bin earlier in PATH or remove $shadow." }
        Write-Warning "'stackbite' in $($shadows[$shadow] -join ' and ') runs $shadow, not the installed launcher $launcher. $advice"
    }
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ('stackbite-bootstrap-' + [Guid]::NewGuid().ToString('N'))
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$rule = New-Object Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
if ($PSVersionTable.PSEdition -eq 'Core') {
    [IO.FileSystemAclExtensions]::CreateDirectory($acl, $temp) | Out-Null
} else {
    [IO.Directory]::CreateDirectory($temp, $acl) | Out-Null
}
try {
    $zip = Join-Path $temp 'release.zip'
    Write-Host "Downloading Stackbite $version..."
    $client = New-Object Net.WebClient
    $restoreTls = $false
    try {
        if ($url -like 'https://*') {
            $prevTls = [Net.ServicePointManager]::SecurityProtocol
            if ($prevTls -ne 0 -and (($prevTls -band [Net.SecurityProtocolType]::Tls12) -eq 0)) {
                [Net.ServicePointManager]::SecurityProtocol = $prevTls -bor [Net.SecurityProtocolType]::Tls12
                $restoreTls = $true
            }
        }
        $client.DownloadFile($url, $zip)
    } finally {
        if ($restoreTls) { [Net.ServicePointManager]::SecurityProtocol = $prevTls }
        $client.Dispose()
    }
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
    if (([regex]::Matches($installer, '\$PSScriptRoot\b')).Count -ne 1) { throw 'Unexpected installer context' }
    $installer = $installer.Replace('$PSScriptRoot', '$bootstrapBundle')
    Write-Host 'Installing verified release...'
    $installBlock = [ScriptBlock]::Create($installer)
    & $installBlock -AddToPath:(-not $NoPathUpdate)
    Write-StackbitePathWarning (Join-Path $env:USERPROFILE '.local\bin') $env:Path (
        [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User'))
    if (-not $NoRun -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) {
        $exe = Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'Stackbite\app') ($version + '-' + $commit.Substring(0, 12))) 'stackbite.exe'
        & $exe
        if ($LASTEXITCODE -ne 0) { Write-Warning "Stackbite installation succeeded, but Stackbite exited with code $LASTEXITCODE." }
    }
} finally {
    if ([IO.Directory]::Exists($temp)) { [IO.Directory]::Delete($temp, $true) }
}
