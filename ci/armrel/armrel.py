"""ARM64 release lane for the pinned private StackBite source on a hosted ARM runner.

  pin    print the pinned source commit
  run    build the terminal core, the Rust package and the release archive, then run the packaged checks
  seal   encrypt the private logs for the recipient certificate

Command output and the built archive go to RUNNER_TEMP/private-diagnostics only, which is uploaded as
ciphertext. Stdout and RUNNER_TEMP/public-summary carry step names, exit codes, durations and digests.
"""
import hashlib, json, os, pathlib, re, shutil, subprocess, sys, tarfile, time, urllib.request, uuid, zipfile

HERE = pathlib.Path(__file__).resolve().parent
PIN = json.loads((HERE / 'pin.json').read_text(encoding='utf-8'))
CERT = HERE / 'diagnostics-recipient.pem'
CERT_SHA256 = '3dd53013ff2a4670174a2e7f7a863143db4aa99b6abf3601851d45e903e4827d'
KEEP = 32 << 20   # bytes kept from the end of each private log
WINDOWS = os.name == 'nt'
PLATFORM = 'windows-arm64' if WINDOWS else 'linux-arm64'
TARGET = 'aarch64-pc-windows-msvc' if WINDOWS else 'aarch64-unknown-linux-gnu'
BINS = ['stackbite-agent', 'stackbite-launcher', 'stackbite-managementd', 'stackbite-remote',
        'stackbite-remote-bridge', 'stackbite-terminald', 'stackbite-tui']
SECRETS = ('GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_CACHE_URL',
           'ACTIONS_RESULTS_URL', 'ACTIONS_RUNTIME_URL')


def roots():
    temp = pathlib.Path(os.environ['RUNNER_TEMP'])
    return temp / 'private-diagnostics', temp / 'public-summary', temp / 'w'


def step(steps, name, argv, log, cwd, timeout, env=None):
    started = time.monotonic()
    code = None
    print('start', name, flush=True)
    with open(log, 'wb') as out:
        try:
            process = subprocess.Popen([str(a) for a in argv], cwd=cwd, stdout=out, stderr=subprocess.STDOUT,
                                       stdin=subprocess.DEVNULL, env=env)
        except OSError:
            status = 'not_started'
        else:
            try:
                code = process.wait(timeout)
                status = 'passed' if code == 0 else 'failed'
            except subprocess.TimeoutExpired:
                status = 'timeout'
                if WINDOWS:   # the children too: they would keep their files open for the next attempt
                    subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'], capture_output=True)
                else:
                    process.kill()
                process.wait()
    record = dict(name=name, status=status, exit_code=code, seconds=round(time.monotonic() - started, 1))
    steps.append(record)
    print('step', json.dumps(record), flush=True)
    return status == 'passed'


def user_owned_files():
    """Hosted Windows runners run elevated, so new files are owned by BUILTIN\\Administrators and the
    product's owner-private checks refuse them. Make the user the default owner for this process tree."""
    import ctypes
    from ctypes import wintypes
    adv = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    adv.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    adv.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD,
                                        ctypes.POINTER(wintypes.DWORD)]
    adv.SetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    token = wintypes.HANDLE()
    if not adv.OpenProcessToken(kernel.GetCurrentProcess(), 0x88, ctypes.byref(token)):   # ADJUST_DEFAULT | QUERY
        return False
    size = wintypes.DWORD()
    adv.GetTokenInformation(token, 1, None, 0, ctypes.byref(size))                         # TokenUser
    buffer = ctypes.create_string_buffer(size.value)
    if not adv.GetTokenInformation(token, 1, buffer, size, ctypes.byref(size)):
        return False
    owner = ctypes.c_void_p(ctypes.cast(buffer, ctypes.POINTER(ctypes.c_void_p))[0])
    return bool(adv.SetTokenInformation(token, 4, ctypes.byref(owner), ctypes.sizeof(owner)))   # TokenOwner


def download(pin, path):
    """A pinned download, refused unless its SHA256 is the pinned one."""
    with urllib.request.urlopen(pin['url'], timeout=300) as response, open(path, 'wb') as out:
        shutil.copyfileobj(response, out)
    if hashlib.sha256(path.read_bytes()).hexdigest() != pin['sha256']:
        raise ValueError('pinned download digest')
    return path


def fetch_conpty(work):
    """The ARM64 conpty.dll and OpenConsole.exe of the pinned Microsoft NuGet package, with its notices."""
    package = download(PIN['conpty'], work / 'conpty.nupkg')
    target = work / 'conpty-arm64'
    target.mkdir()
    with zipfile.ZipFile(package) as z:
        for member, name in (('runtimes/win-arm64/native/conpty.dll', 'conpty.dll'),
                             ('build/native/runtimes/arm64/OpenConsole.exe', 'OpenConsole.exe'),
                             ('Microsoft.Windows.Console.ConPTY.nuspec', 'Microsoft.Windows.Console.ConPTY.nuspec')):
            (target / name).write_bytes(z.read(member))
    shutil.copyfile(HERE / 'ConPTY-MIT.txt', target / 'ConPTY-MIT.txt')
    return target


def fetch_zig(work, key):
    """One pinned official Zig archive, unpacked. Windows takes the x86_64 Zig and runs it under emulation: the
    native aarch64 Zig 0.16.0 ended `zig build` and `zig build-exe` of an empty project with 0xC0000005 and
    0xC0000374 on windows-11-arm (runs 46423235117 and 46425021257)."""
    pin = PIN['zig'][key]
    archive = download(pin, work / pin['url'].rsplit('/', 1)[1])
    target = work / ('zig-' + key)
    if WINDOWS:
        with zipfile.ZipFile(archive) as z:
            z.extractall(target)
    else:
        with tarfile.open(archive) as t:
            t.extractall(target, filter='tar')
    top, = [p for p in target.iterdir() if p.is_dir()]
    return top / ('zig.exe' if WINDOWS else 'zig')


def clone_ghostty(source, target):
    """The pinned upstream checkout for the core builder. The released x64 cores were built from a checkout with
    CRLF line ends and the product pins the packaged upstream notice by those bytes, so check out the same way
    whatever this runner's own Git setting is."""
    builder = (source / 'scripts/build_terminal_core.py').read_text(encoding='utf-8')
    pin = re.search(r"^PIN = '([0-9a-f]{40})'$", builder, re.M).group(1)
    for argv in (['clone', '--quiet', '--no-checkout', '-c', 'core.autocrlf=true', '-c', 'core.longpaths=true',
                  'https://github.com/ghostty-org/ghostty.git', str(target)],
                 ['-C', str(target), 'checkout', '--quiet', '--detach', pin]):
        subprocess.run(['git', *argv], check=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=900)


def msvc_environment():
    """The process environment after VsDevCmd for a native ARM64 build."""
    where = pathlib.Path(os.environ['ProgramFiles(x86)']) / 'Microsoft Visual Studio/Installer/vswhere.exe'
    install = subprocess.check_output([str(where), '-latest', '-products', '*', '-requires',
                                       'Microsoft.VisualStudio.Component.VC.Tools.ARM64', '-property', 'installationPath'],
                                      text=True).strip().splitlines()[0]
    batch = pathlib.Path(install) / 'Common7/Tools/VsDevCmd.bat'
    out = subprocess.check_output(f'"{batch}" -arch=arm64 -host_arch=arm64 >nul && set', shell=True, text=True)
    return dict(line.split('=', 1) for line in out.splitlines() if '=' in line)


def clean(env):
    env = dict(env)
    for name in list(env):
        if name in SECRETS or name.upper().startswith(('STACKBITE', 'INPUT_')):
            del env[name]
    env.update(PYTHONUTF8='1', PYTHONDONTWRITEBYTECODE='1', STACKBITE_UPDATE_CHECK='0', CARGO_INCREMENTAL='0',
               CARGO_TERM_COLOR='never')
    return env


def core_directory(built, core):
    """The packaged terminal-core directory: the library, its manifest, the dependency manifest and notices."""
    manifest = json.loads((built / 'manifest.json').read_text(encoding='utf-8'))
    core.mkdir()
    for name in ('manifest.json', 'ghostty-build.zig.zon', manifest['library']):
        shutil.copyfile(built / name, core / name)
    shutil.copytree(built / 'licenses', core / 'licenses')
    return manifest


def rust_arguments(source, work, toolchains, exe):
    argv = ['scripts/build_rust_terminal.py', '--source', source, '--version', PIN['version'], '--toolchain', PIN['toolchain'],
            '--target', TARGET]
    for flag, version, tool in (('--cargo', 'toolchain', 'cargo'), ('--rustc', 'toolchain', 'rustc'),
                                ('--msrv-cargo', 'msrv', 'cargo'), ('--msrv-rustc', 'msrv', 'rustc')):
        argv += [flag, f'{toolchains}/{PIN[version]}-{TARGET}/bin/{tool}{exe}']
    argv += ['--cache-dir', f'{work}/release-cache', '--output', f'{work}/rust-package', '--lane-mode', 'concurrent',
             '--jobs', '3', '--msrv-jobs', '2', '--core-directory', f'{work}/core',
             '--project-license', 'rust/PROJECT-NOTICE.txt', '--update-public-key', f'{work}/inputs/update-public.pub']
    if (HERE / 'runtime-capsules.json').is_file():
        argv += ['--runtime-capsule-catalog', f'{work}/inputs/runtime-capsules.json']
    for name in BINS:
        argv += ['--bin', name]
    return argv


LINUX_BUILD = r'''set -euo pipefail
umask 077
python3.12 -m venv /w/venv
/w/venv/bin/python -m pip --isolated --no-cache-dir install --disable-pip-version-check --no-input --only-binary=:all: -r /src/requirements-build.txt
mkdir -p /w/native /w/home /w/t /w/state
cp -L /usr/lib64/libgcc_s.so.1 /w/native/libgcc_s.so.1
export PATH=/w/venv/bin:/opt/rh/gcc-toolset-14/root/usr/bin:/usr/bin:/bin HOME=/w/home TMPDIR=/w/t
export RUSTUP_HOME=/opt/rustup CARGO_HOME=/w/cargo RUSTUP_AUTO_INSTALL=0 CARGO_INCREMENTAL=0 CARGO_TERM_COLOR=never
export PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1 STACKBITE_STATE_DIR=/w/state STACKBITE_UPDATE_CHECK=0 STACKBITE_RELEASE_COMMIT=@COMMIT@
cd /src
licenses=()
for n in /usr/share/licenses/libgcc/*; do licenses+=(--native-dependency-license "libgcc_s.so.1=$n"); done
python -B @RUST@ --glibc-floor 2.28 --linux-sysroot / --linker /opt/rh/gcc-toolset-14/root/usr/bin/gcc \
  --native-dependency /w/native/libgcc_s.so.1 "${licenses[@]}"
pkg=(--version @VERSION@ --rust-package /w/rust-package --update-public-key /w/inputs/update-public.pub --await-signature --max-glibc 2.28 --target-sysroot /)
python -B scripts/build_linux_release.py "${pkg[@]}" --output /w/archives
python -B scripts/build_linux_release.py "${pkg[@]}" --output /w/archives-repro
'''

STAMPED = ('portable.json', 'runtime/build-info.json', 'SHA256SUMS', 'SHA256SUMS.json')


def archive_inventory(archive, root_name):
    """Every member of a release archive: its tar metadata, the SHA256 of each file, and the stamped files' bytes."""
    meta, files, stamped = {}, {}, {}
    with tarfile.open(archive) as bundle:
        for member in bundle:
            name = member.name.removeprefix(root_name + '/')
            meta[name] = (member.type, member.mode, member.uid, member.gid, member.linkname, member.size)
            if member.isfile():
                data = bundle.extractfile(member).read()
                files[name] = hashlib.sha256(data).hexdigest()
                if name in STAMPED:
                    stamped[name] = data
    return meta, files, stamped


def same_payload(first, second, root_name):
    """Two packagings of one Rust build hold the same members and bytes. Only the build time, and the checksum lists
    that cover it, may differ; the gzip header carries a time too, so the archives are never equal byte for byte
    (the 0.8.2 x86_64 check: release082 linux-repro.py)."""
    (meta, files, stamped), (meta2, files2, stamped2) = (archive_inventory(a, root_name) for a in (first, second))
    differing = sorted(n for n in files if files[n] != files2.get(n))
    if meta != meta2 or not set(differing) <= set(STAMPED):
        raise ValueError('archive members differ: ' + ', '.join(differing[:20]))
    for name in STAMPED[:2]:
        one, two = (json.loads(s[name]) for s in (stamped, stamped2))
        one.pop('built_at'), two.pop('built_at')
        if one != two:
            raise ValueError('stamped file differs beyond its build time: ' + name)
    return dict(members=len(meta), identical_files=len(files) - len(differing), differing_files=differing)


def mode_run():
    private, public, work = roots()
    owner = user_owned_files() if WINDOWS else None
    for d in (private, public, work, work / 'inputs'):
        d.mkdir(mode=0o700)
    source = pathlib.Path(os.environ['GITHUB_WORKSPACE']) / '.ci-private-source'
    commit, version = PIN['commit'], PIN['version']
    root_name = f'stackbite-{version}-{PLATFORM}-{commit[:12]}'
    archive_name = root_name + ('.zip' if WINDOWS else '.tar.gz')
    shutil.copyfile(HERE / 'update-public.pub', work / 'inputs/update-public.pub')
    if (HERE / 'runtime-capsules.json').is_file():
        # A release build embeds the released catalog: the bytes here must be the pinned ones.
        if hashlib.sha256((HERE / 'runtime-capsules.json').read_bytes()).hexdigest() != PIN['catalog_sha256']:
            raise ValueError('runtime capsule catalog digest')
        shutil.copyfile(HERE / 'runtime-capsules.json', work / 'inputs/runtime-capsules.json')
    env = clean(os.environ)
    python = sys.executable
    steps, facts = [], {}
    ok = True

    def run(name, argv, timeout, cwd=source, environment=None):
        nonlocal ok
        if not ok:
            steps.append(dict(name=name, status='not_run', exit_code=None, seconds=0))
            return False
        ok = step(steps, name, argv, private / (name + '.log'), cwd, timeout, environment or env)
        return ok

    def call(name, function):
        """A step done in this process; its error text stays private."""
        nonlocal ok
        if not ok:
            steps.append(dict(name=name, status='not_run', exit_code=None, seconds=0))
            return None
        started = time.monotonic()
        try:
            value = function()
            status = 'passed'
        except Exception as error:
            (private / (name + '.log')).write_text(repr(error), encoding='utf-8')
            value, status, ok = None, 'failed', False
        record = dict(name=name, status=status, exit_code=None, seconds=round(time.monotonic() - started, 1))
        steps.append(record)
        print('step', json.dumps(record), flush=True)
        return value

    zig = call('zig', lambda: fetch_zig(work, 'windows' if WINDOWS else 'linux'))
    core_build = work / 'core-build'
    core_argv = lambda upstream: [python, '-B', 'scripts/build_terminal_core.py', '--zig', zig, '--source', upstream,
                                  '--output', core_build]
    if WINDOWS and ok:
        # The x86_64 Zig runs under emulation here and fetches the upstream's dependencies itself. Of four builds two
        # passed (510 s, 537 s), one stopped making progress (run 46428510990) and one lost a download
        # ("HttpConnectionClosing", run 46447132985). An attempt that does not pass starts again from a clean checkout.
        attempts = []
        for n in (1, 2, 3):
            upstream, core_build = work / f'ghostty-{n}', work / f'core-build-{n}'
            if call(f'ghostty-{n}', lambda: clone_ghostty(source, upstream) or True):
                step(attempts, 'core', core_argv(upstream), private / f'core-{n}.log', source, 1200, env)
            if not attempts or attempts[-1]['status'] == 'passed':
                break
        steps.append(dict(attempts[-1] if attempts else dict(status='not_run', exit_code=None, seconds=0), name='core',
                          attempts=len(attempts)))
        ok = ok and steps[-1]['status'] == 'passed'
    else:
        call('ghostty', lambda: clone_ghostty(source, work / 'ghostty'))
        run('core', core_argv(work / 'ghostty'), 3600)
    manifest = call('core-directory', lambda: core_directory(core_build, work / 'core'))
    if manifest:
        facts['core'] = {k: manifest.get(k) for k in ('target', 'cpu', 'sha256', 'zig_sha256', 'zig_version', 'ghostty_commit',
                                                      'simd', 'kitty_graphics', 'max_glibc_import')}
    if WINDOWS:
        rustup = pathlib.Path(env.get('RUSTUP_HOME') or pathlib.Path.home() / '.rustup')
        for name in ('toolchain', 'msrv'):
            extra = ['--component', 'llvm-tools'] if name == 'toolchain' else []
            run('rustup-' + name, ['rustup', 'toolchain', 'install', f'{PIN[name]}-{TARGET}', '--profile', 'minimal',
                                   '--no-self-update', *extra], 1800)
        run('venv', [python, '-m', 'venv', work / 'venv'], 600)
        venv = work / 'venv/Scripts/python.exe'
        run('requirements', [venv, '-m', 'pip', '--isolated', '--no-cache-dir', 'install', '--disable-pip-version-check',
                             '--no-input', '--only-binary=:all:', '-r', HERE / 'requirements-windows-arm64.txt'], 900)
        build_env = call('msvc', lambda: clean(msvc_environment()))
        if build_env:
            build_env.update(RUSTUP_AUTO_INSTALL='0', RUSTUP_HOME=str(rustup), CARGO_HOME=str(work / 'cargo'))
            for key in ('HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP'):
                (work / 'profile' / key.lower()).mkdir(parents=True)
                build_env[key] = str(work / 'profile' / key.lower())
            build_env.update(STACKBITE_STATE_DIR=str(work / 'state'), STACKBITE_RELEASE_COMMIT=commit)
        conpty = call('conpty', lambda: fetch_conpty(work))
        argv = rust_arguments(source, work.as_posix(), (rustup / 'toolchains').as_posix(), '.exe')
        run('rust', [venv, '-B', *argv, '--conpty-directory', conpty], 10800, environment=build_env)
        run('package', [venv, '-B', 'scripts/build_release.py', '--await-signature', '--update-public-key',
                        work / 'inputs/update-public.pub', '--rust-package', work / 'rust-package', '--version', version,
                        '--output', work / 'archives'], 1800, environment=build_env)
    else:
        user = f'{os.getuid()}:{os.getgid()}'
        run('image', ['docker', 'build', '--quiet', '--build-arg', f'TOOLCHAIN={PIN["toolchain"]}', '--build-arg',
                      f'MSRV={PIN["msrv"]}', '-t', 'sb-armrel', HERE / 'linux'], 2400, cwd=HERE)
        script = LINUX_BUILD.replace('@COMMIT@', commit).replace('@VERSION@', version).replace('@ARCHIVE@', archive_name)
        script = script.replace('@RUST@', ' '.join(str(a) for a in rust_arguments('/src', '/w', '/opt/rustup/toolchains', '')))
        (work / 'inputs/build.sh').write_text(script, encoding='utf-8', newline='\n')
        run('build', ['docker', 'run', '--rm', '--user', user, '-v', f'{source}:/src', '-v', f'{work}:/w',
                      'sb-armrel', 'bash', '/w/inputs/build.sh'], 10800, cwd=HERE)
        call('archive-repro', lambda: facts.update(archive_reproducibility=same_payload(
            work / 'archives' / archive_name, work / 'archives-repro' / archive_name, root_name)))
    bundle = work / 'archives' / root_name
    archive = work / 'archives' / archive_name

    def publish():
        awaiting = pathlib.Path(str(archive) + '.awaiting-signature.json')
        (private / 'release').mkdir()
        for item in (archive, awaiting):
            shutil.copyfile(item, private / 'release' / item.name)
        facts['archive'] = dict(name=archive.name, sha256=hashlib.sha256(archive.read_bytes()).hexdigest(),
                                bytes=archive.stat().st_size)
        for name in ('manifest.json', 'reproducibility.json'):
            item = work / 'rust-package' / name
            if item.is_file():
                shutil.copyfile(item, private / ('rust-package-' + name))
        package = json.loads((work / 'rust-package/manifest.json').read_text(encoding='utf-8'))
        facts['rust_reproducibility'] = package.get('reproducibility')
    call('archive', publish)

    # Every packaged check runs even when an earlier one fails: one run should show all of them.
    built = ok
    short = pathlib.Path('C:/t' if WINDOWS else pathlib.Path.home())
    short.mkdir(exist_ok=True)
    scratch = []

    def fresh(tag):
        scratch.append(short / ('q' + tag + uuid.uuid4().hex[:8]))
        return scratch[-1]

    qa = clean(os.environ)
    checks = [
        ('lifecycle-single', [python, '-B', 'scripts/qa/lifecycle_regression.py', '--bundle', bundle, '--qa-root', fresh('l'),
                              '--expect-commit', commit, '--expect-version', version], 3600),
        ('native-pty', [python, '-B', 'ci/native120/native-runtime-qa.py', bundle, source, fresh('p')], 3600),
        ('smoke', [python, '-B', 'scripts/qa/smoke/smoke.py', '--bundle', bundle, '--root', fresh('s'),
                   '--receipt', private / 'smoke.json'], 5400),
    ]
    for name, argv, timeout in checks:
        ok = built
        run(name, argv, timeout, environment=qa)
    ok = built and all(item['status'] == 'passed' for item in steps)
    if built and not ok:
        # What the failed checks recorded about each product command they ran, and the product's own logs.
        for root in scratch:
            for log in sorted({*root.rglob('*.log'), *(root / 'logs').rglob('*')}) if root.is_dir() else ():
                try:
                    if log.is_file() and log.stat().st_size <= 1 << 20:
                        target = private / 'qa' / root.name / log.relative_to(root)
                        target.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(log, target)
                except OSError:
                    pass
            # The state the product left behind: small records only, and where everything is.
            kept, listing = 0, []
            for item in sorted(root.rglob('*')) if root.is_dir() else ():
                try:
                    if not item.is_file():
                        continue
                    size = item.stat().st_size
                    listing.append(f'{size}\t{item.relative_to(root).as_posix()}')
                    under_state = 'state' in item.relative_to(root).parts[:-1]
                    if under_state and item.suffix != '.log' and size <= 1 << 18 and kept < 300:
                        target = private / 'qa' / root.name / item.relative_to(root)
                        target.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(item, target)
                        kept += 1
                except (OSError, ValueError):
                    pass
            if listing:
                (private / 'qa' / root.name).mkdir(parents=True, exist_ok=True)
                (private / 'qa' / root.name / 'tree.txt').write_text('\n'.join(listing[:20000]) + '\n', encoding='utf-8')
        for note in sorted([*short.glob('broker-diag-*.txt'), *short.glob('cim-helper-*.err')]):
            try:
                (private / 'trial').mkdir(exist_ok=True)
                shutil.copyfile(note, private / 'trial' / note.name)
            except OSError:
                pass
        if WINDOWS:
            # Who owns what a process started through CIM creates (the product starts its Room service that way),
            # and whether a product process crashed.
            probe = short / 'cimprobe'
            probe.mkdir(exist_ok=True)
            script = (
                "$ErrorActionPreference='Continue';"
                "whoami /user /groups | Out-String -Width 300;"
                f"Set-Content -LiteralPath '{probe}\\direct.txt' -Value x;"
                f"$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{{CommandLine='cmd.exe /c echo x > {probe}\\cim.txt'}};"
                "'cim create: ' + $r.ReturnValue + ' pid ' + $r.ProcessId; Start-Sleep -Seconds 3;"
                f"$p=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{{CommandLine='cmd.exe /c \"{bundle}\\stackbite.exe\" --version > {probe}\\version.txt 2>&1 & echo %errorlevel% > {probe}\\version-exit.txt'}};"
                "'cim product: ' + $p.ReturnValue + ' pid ' + $p.ProcessId; Start-Sleep -Seconds 20;"
                f"Get-ChildItem -LiteralPath '{probe}' | ForEach-Object {{ '--- ' + $_.Name + ' ' + $_.LastWriteTime.ToString('o'); Get-Content -LiteralPath $_.FullName }};"
                f"cmd.exe /c dir /q '{probe}' | Out-String -Width 300;"
                "'PSModulePath=' + $env:PSModulePath;"
                "Get-WinEvent -FilterHashtable @{LogName='Application';Level=2;StartTime=(Get-Date).AddMinutes(-20)} -MaxEvents 30 "
                "-ErrorAction SilentlyContinue | ForEach-Object { $_.TimeCreated.ToString('o') + ' ' + $_.ProviderName + ' ' + $_.Id + ' ' + "
                "($_.Message -replace '\\s+',' ') } | Out-String -Width 2000"
            )
            ok = True
            run('windows-probe', ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], 180,
                environment=qa)
            ok = False
    if WINDOWS and built:
        # How long Windows PowerShell takes for the product's process-creation helper and for each part of the
        # earlier one, each in a profile it has never run in. Seconds and exit codes only.
        scripts = dict(
            nothing="$x=1",
            json_cmdlet="$x='{}'|ConvertFrom-Json",
            cim_instance_cmdlet="$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}",
            wmi_class_type="$c=[wmiclass]'Win32_Process'",
            helper_without_cmdlets="$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[void][Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions');$v=[Web.Script.Serialization.JavaScriptSerializer]::new().DeserializeObject([Console]::In.ReadToEnd());$s=([wmiclass]'Win32_ProcessStartup').CreateInstance();$s.ShowWindow=[uint16]0;$s.CreateFlags=[uint32]520;$s.EnvironmentVariables=[string[]]$v['environment'];$c=[wmiclass]'Win32_Process';$p=$c.GetMethodParameters('Create');$p['CommandLine']=[string]$v['command'];$p['ProcessStartupInformation']=$s;$r=$c.InvokeMethod('Create',$p,$null);$q=[string][char]34;[Console]::Out.Write('{'+$q+'result'+$q+':'+[uint32]$r['ReturnValue']+','+$q+'pid'+$q+':'+[uint32]$r['ProcessId']+'}')",
            helper_with_cmdlets="$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);$v=[Console]::In.ReadToEnd()|ConvertFrom-Json;$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0;CreateFlags=[uint32]520;EnvironmentVariables=[string[]]$v.environment};$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=[string]$v.command;ProcessStartupInformation=$s};@{result=[uint32]$r.ReturnValue;pid=[uint32]$r.ProcessId}|ConvertTo-Json -Compress",
        )
        keep = {'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'PATH', 'LANG', 'LC_ALL', 'APPDATA', 'LOCALAPPDATA',
                'COMSPEC', 'SYSTEMDRIVE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE',
                'LOGONSERVER', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
                'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC', 'PSMODULEPATH',
                'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432', 'OS'}
        base = {key: value for key, value in qa.items() if key.upper() in keep}
        system = next((value for key, value in base.items() if key.upper() == 'SYSTEMROOT'), r'C:\Windows')
        shell = str(pathlib.Path(system) / 'System32/WindowsPowerShell/v1.0/powershell.exe')
        payload = json.dumps(dict(command='cmd.exe /c exit 0', environment=['SystemRoot=' + system])).encode()
        timing, notes = {}, []

        def helper_trial(name, module_path):
            label = f'{name}.{module_path}_path'
            trial = {key: value for key, value in base.items() if key.upper() not in
                     ('HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA') and (key.upper() != 'PSMODULEPATH' or module_path == 'inherited')}
            if module_path == 'system':
                # What the packaged checks give the product.
                trial['PSMODULEPATH'] = os.path.join(system, 'system32', 'WindowsPowerShell', 'v1.0', 'Modules')
            profile = short / ('h' + uuid.uuid4().hex[:8])
            (profile / 'AppData/Local').mkdir(parents=True, exist_ok=True)
            (profile / 'AppData/Roaming').mkdir(parents=True, exist_ok=True)
            trial.update(HOME=str(profile), USERPROFILE=str(profile), LOCALAPPDATA=str(profile / 'AppData/Local'),
                         APPDATA=str(profile / 'AppData/Roaming'))
            started = time.monotonic()
            try:
                done = subprocess.run([shell, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', scripts[name]],
                                      input=payload, capture_output=True, env=trial, timeout=120, creationflags=0x08000000)
                code, out, err = done.returncode, done.stdout, done.stderr
            except subprocess.TimeoutExpired as late:
                code, out, err = 'timeout', late.stdout or b'', late.stderr or b''
            except OSError as error:
                code, out, err = 'not_started', b'', repr(error).encode()
            timing[label] = dict(seconds=round(time.monotonic() - started, 2), exit=code)
            notes.append(f'{label} {timing[label]} stdout={out[:300]!r} stderr={err[:1500]!r}')

        try:
            for name in scripts:
                helper_trial(name, 'system')
            helper_trial('helper_without_cmdlets', 'no')
            helper_trial('helper_without_cmdlets', 'inherited')
        except Exception as error:
            notes.append(repr(error))
        (private / 'helper-timing.log').write_text('\n'.join(notes) + '\n', encoding='utf-8')
        facts['helper_timing'] = timing
    receipt = private / 'smoke.json'
    if receipt.is_file():
        try:
            smoke = json.loads(receipt.read_text(encoding='utf-8-sig'))
            facts['smoke'] = dict(counts=smoke.get('counts'), complete=smoke.get('complete'), finished=smoke.get('finished'),
                                  exit_code=smoke.get('exit_code'), commit=smoke.get('commit'),
                                  outcomes={s.get('id'): s.get('outcome') for s in smoke.get('scenarios') or []})
        except Exception:
            facts['smoke'] = 'receipt_unreadable'
    host = dict(runner_os=os.environ.get('RUNNER_OS'), runner_arch=os.environ.get('RUNNER_ARCH'),
                image_os=os.environ.get('ImageOS'), image_version=os.environ.get('ImageVersion'),
                python=sys.version.split()[0], machine=__import__('platform').machine())
    summary = dict(schema='stackbite.armrel.public-summary.v1', platform=PLATFORM, target=TARGET, source_commit=commit,
                   version=version, toolchain=PIN['toolchain'], msrv=PIN['msrv'], catalog=(HERE / 'runtime-capsules.json').is_file(),
                   user_owned_files=owner, host=host, steps=steps, passed=ok, **facts)
    (public / 'public-summary.json').write_text(json.dumps(summary, indent=2) + '\n', encoding='utf-8')
    print('summary', json.dumps(summary), flush=True)
    return 0 if ok else 1


def openssl():
    for candidate in (r'C:\Program Files\Git\usr\bin\openssl.exe', shutil.which('openssl')):
        if candidate and os.path.isfile(candidate):
            version = subprocess.run([candidate, 'version'], capture_output=True, text=True).stdout
            if version.startswith('OpenSSL 3.'):
                return candidate
    return None


def mode_seal():
    private, public, _ = roots()
    public.mkdir(mode=0o700, exist_ok=True)
    if not private.is_dir():
        print('diagnostics=absent')
        return 0
    # A Windows checkout may hand the certificate over with CRLF line ends.
    pem = CERT.read_bytes().replace(b'\r\n', b'\n')
    if hashlib.sha256(pem).hexdigest() != CERT_SHA256:
        print('diagnostics=certificate_refused')
        return 1
    cert = private.parent / 'diagnostics-recipient.pem'
    cert.write_bytes(pem)
    ssl = openssl()
    if not ssl:
        print('diagnostics=openssl_unavailable')
        return 1
    payload = private.parent / 'diagnostics-payload.tar'
    count = 0
    with tarfile.open(payload, 'w', format=tarfile.PAX_FORMAT) as tar:
        for path in sorted(private.rglob('*')):
            if path.is_symlink() or not path.is_file():
                continue
            size = path.stat().st_size
            info = tarfile.TarInfo(('ci-out' / path.relative_to(private)).as_posix())
            with open(path, 'rb') as handle:
                if size > KEEP and path.parent.name != 'release':   # the archive travels whole
                    handle.seek(size - KEEP)
                    size = KEEP
                info.size = size
                tar.addfile(info, handle)
            count += 1
    if not count:
        print('diagnostics=archive_empty')
        return 1
    cms = public / 'private-diagnostics.cms'
    done = subprocess.run([ssl, 'cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'DER', '-in', str(payload),
                           '-out', str(cms), '-recip', str(cert), '-keyopt', 'rsa_padding_mode:oaep',
                           '-keyopt', 'rsa_oaep_md:sha256'], capture_output=True)
    payload.unlink()
    if done.returncode != 0:
        cms.unlink(missing_ok=True)
        print('diagnostics=encryption_failed')
        return 1
    envelope = dict(format='openssl-cms-authenveloped-der', cipher='AES-256-GCM', recipient='RSA-3072-OAEP-SHA256',
                    recipient_certificate_sha256=CERT_SHA256, ciphertext_sha256=hashlib.sha256(cms.read_bytes()).hexdigest(),
                    ciphertext_bytes=cms.stat().st_size, members=count, plaintext_uploaded=False)
    (public / 'diagnostics-envelope.json').write_text(json.dumps(envelope, indent=2) + '\n', encoding='utf-8')
    print('diagnostics=encrypted')
    return 0


if __name__ == '__main__':
    mode = sys.argv[1] if len(sys.argv) == 2 else ''
    if mode == 'pin':
        print(PIN['commit'])
        sys.exit(0)
    try:
        sys.exit({'run': mode_run, 'seal': mode_seal}[mode]())
    except Exception as error:   # the message may quote private paths or output
        print('armrel=internal_error', type(error).__name__)
        sys.exit(2)
