: "$((__stackbite_download_status=$?))"; if [ "$__stackbite_download_status" != 0 ]; then unset __stackbite_download_status; return 1; fi; unset __stackbite_download_status; sh -c 'file=$(mktemp "${TMPDIR:-/tmp}/stackbite-bootstrap.XXXXXXXX") || exit 1; trap '\''rm -f "$file"'\'' EXIT; trap '\''exit 1'\'' HUP INT TERM; curl -fsSL -o "$file" "https://raw.githubusercontent.com/Shinick-Han/stackbite/refs/tags/v0.13.15/install.sh" || exit; set -- $(sha256sum "$file" 2>/dev/null || shasum -a 256 "$file"); [ "$1" = "a6d21269a51110b45d1df4ca6d0996e8ecfc184838f6cedcd5f3e1c9ccd4fb87" ] || { echo "Stackbite: install.sh does not match its pinned SHA-256; nothing was run." >&2; exit 1; }; sh "$file"'; return $?
@echo off
setlocal
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
if /I not "%~1"=="True" (>&2 echo Stackbite: the download failed or this file was run directly. Use the documented one-line command or install.ps1.& exit /b 1)
set "_STACKBITE_BOOTSTRAP_NORUN=0"
set "_STACKBITE_BOOTSTRAP_NOPATH=0"
rem No goto here: this file has LF line endings, and cmd misses a label at some byte offsets of such a file.
for %%A in (%*) do if /I "%%~A"=="--no-run" (set "_STACKBITE_BOOTSTRAP_NORUN=1") else if /I "%%~A"=="--no-path-update" (set "_STACKBITE_BOOTSTRAP_NOPATH=1") else if /I not "%%~A"=="True" (>&2 echo Unknown installation option.& exit /b 2)
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "$ErrorActionPreference = 'Stop'; try { $bytes = (Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/Shinick-Han/stackbite/refs/tags/v0.13.15/install.ps1').RawContentStream.ToArray(); if ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-', '') -ne '2a8ddedafe9b58c1de735082943d21b5cf6151273a281ce75e1e7fd6aac713d2') { throw 'Stackbite: install.ps1 does not match its pinned SHA-256; nothing was run.' }; $block = [scriptblock]::Create([Text.Encoding]::UTF8.GetString($bytes)); & $block -NoRun:($env:_STACKBITE_BOOTSTRAP_NORUN -eq '1') -NoPathUpdate:($env:_STACKBITE_BOOTSTRAP_NOPATH -eq '1') } catch { Write-Error $_; exit 1 }"
exit /b %errorlevel%
