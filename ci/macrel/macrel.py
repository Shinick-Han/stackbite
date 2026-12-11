"""Native macOS release lane (arm64 / x86_64) for the pinned private StackBite source.

  pin    print the pinned source commit
  run    build static relays, reproducible 5-binary Rust package, Mach-O 13.0 audited archive, and packaged QA
  seal   encrypt the private logs and built archive for the recipient certificate
"""
import hashlib, json, os, pathlib, platform, shutil, subprocess, sys, tarfile, tempfile, time, urllib.request, uuid

HERE = pathlib.Path(__file__).resolve().parent
PIN = json.loads((HERE / 'pin.json').read_text(encoding='utf-8'))
CERT = HERE / 'diagnostics-recipient.pem'
CERT_SHA256 = '06d993c89c3843e3ac8192b560fd383fbfcbdbf3179f37099dd25c9656c5d2f0'
KEEP = 32 << 20
BINS = ['stackbite-agent', 'stackbite-launcher', 'stackbite-managementd', 'stackbite-terminald', 'stackbite-tui']
SECRETS = ('GITHUB_TOKEN', 'GH_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_CACHE_URL',
           'ACTIONS_RESULTS_URL', 'ACTIONS_RUNTIME_URL')


def lane_info():
    plat = os.environ.get('SB_MAC_PLATFORM', '')
    if plat not in PIN['lanes']:
        raise ValueError(f'Unknown SB_MAC_PLATFORM: {plat!r}')
    return plat, PIN['lanes'][plat]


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
                process.kill()
                process.wait()
    record = dict(name=name, status=status, exit_code=code, seconds=round(time.monotonic() - started, 1))
    steps.append(record)
    print('step', json.dumps(record), flush=True)
    return status == 'passed'


def clean(env):
    env = dict(env)
    for name in list(env):
        if name in SECRETS or name.upper().startswith(('STACKBITE', 'INPUT_')):
            del env[name]
    env.update(PYTHONUTF8='1', PYTHONDONTWRITEBYTECODE='1', STACKBITE_UPDATE_CHECK='0',
               CARGO_INCREMENTAL='0', CARGO_TERM_COLOR='never', LANG='en_US.UTF-8')
    return env


def download(pin, path):
    with urllib.request.urlopen(pin['url'], timeout=300) as response, open(path, 'wb') as out:
        shutil.copyfileobj(response, out)
    if hashlib.sha256(path.read_bytes()).hexdigest() != pin['sha256']:
        raise ValueError('pinned download digest mismatch')
    return path


def verify_native_host(expected_machine):
    if sys.platform != 'darwin':
        raise ValueError('not darwin')
    if platform.machine() != expected_machine:
        raise ValueError(f'machine {platform.machine()} != {expected_machine}')
    out = subprocess.run(['sysctl', '-in', 'sysctl.proc_translated'], capture_output=True, text=True).stdout.strip()
    if out == '1':
        raise ValueError('translated Rosetta host refused')
    return dict(machine=platform.machine(), mac_ver=platform.mac_ver()[0], translated=False)


def fetch_baseline_and_core(work, lane):
    pin = lane['baseline']
    archive = download(pin, work / pin['name'])
    base_dir = work / 'baseline'
    base_dir.mkdir()
    with tarfile.open(archive) as t:
        t.extractall(base_dir, filter='tar')
    old_bundle, = [p for p in base_dir.iterdir() if p.is_dir()]
    core_src = old_bundle / 'private_pty' / '_native' / 'terminal-core'
    shutil.copytree(core_src, work / 'core')
    manifest = json.loads((work / 'core' / 'manifest.json').read_text(encoding='utf-8'))
    return old_bundle, manifest


def mode_run():
    plat, lane = lane_info()
    target = lane['target']
    private, public, work = roots()
    for d in (private, public, work, work / 'inputs', work / 'home', work / 'state', work / 'tmp'):
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
    source = pathlib.Path(os.environ['GITHUB_WORKSPACE']) / '.ci-private-source'
    commit, version = PIN['commit'], PIN['version']
    tc, msrv, minos = PIN['toolchain'], PIN['msrv'], PIN['deployment_target']
    root_name = f'stackbite-{version}-{plat}-{commit[:12]}'
    archive_name = root_name + '.tar.gz'
    shutil.copyfile(HERE / 'update-public.pub', work / 'inputs/update-public.pub')
    reviewed = HERE / lane['reviewed_pins']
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

    host_check = call('host', lambda: verify_native_host(lane['machine']))
    if host_check:
        facts['native_host'] = host_check
    baseline_res = call('baseline-core', lambda: fetch_baseline_and_core(work, lane))
    old_bundle, manifest = baseline_res if baseline_res else (None, None)
    if manifest:
        facts['core'] = {k: manifest.get(k) for k in ('target', 'sha256', 'zig_sha256', 'zig_version', 'ghostty_commit')}

    venv_dir = work / 'venv'
    run('venv', [python, '-m', 'venv', venv_dir], 600)
    venv_py = venv_dir / 'bin/python'
    req = work / 'inputs/requirements.txt'
    req.write_text(f"cryptography=={lane['cryptography']}\n", encoding='ascii')
    run('requirements', [venv_py, '-m', 'pip', '--isolated', '--no-cache-dir', 'install',
                         '--disable-pip-version-check', '--no-input', '--only-binary=:all:', '-r', req], 900)

    rustup_bin = str(pathlib.Path(shutil.which('rustup')).parent)
    sdk = subprocess.check_output(['xcrun', '--sdk', 'macosx', '--show-sdk-path'], text=True).strip()
    clang = subprocess.check_output(['xcrun', '--find', 'clang'], text=True).strip()
    build_env = clean(os.environ)
    build_env.update(
        HOME=str(work / 'home'),
        TMPDIR=str(work / 'tmp'),
        RUSTUP_HOME=str(work / 'rustup'),
        CARGO_HOME=str(work / 'cargo'),
        PATH=f"{venv_dir / 'bin'}:{rustup_bin}:/usr/bin:/bin:/usr/sbin:/sbin",
        SDKROOT=sdk,
        MACOSX_DEPLOYMENT_TARGET=minos,
        STACKBITE_STATE_DIR=str(work / 'state'),
        STACKBITE_RELEASE_COMMIT=commit,
        CARGO_BUILD_JOBS='3',
    )

    run(f'toolchain-{tc}', ['rustup', 'toolchain', 'install', tc, '--profile', 'minimal', '--component', 'llvm-tools'],
        1800, environment=build_env)
    run('rustup-musl', ['rustup', 'target', 'add', '--toolchain', tc,
                        'x86_64-unknown-linux-musl', 'aarch64-unknown-linux-musl'], 900, environment=build_env)
    run(f'toolchain-{msrv}', ['rustup', 'toolchain', 'install', msrv, '--profile', 'minimal'],
        1800, environment=build_env)

    build_env['RUSTUP_AUTO_INSTALL'] = '0'
    tc_bin = work / 'rustup/toolchains' / f'{tc}-{target}' / 'bin'
    msrv_bin = work / 'rustup/toolchains' / f'{msrv}-{target}' / 'bin'

    run('relays', [venv_py, '-B', 'scripts/build_relay_binaries.py', '--source', source,
                   '--cargo', tc_bin / 'cargo', '--rustc', tc_bin / 'rustc',
                   '--toolchain', tc, '--output', work / 'relays'], 1800, environment=build_env)

    rust_argv = [
        venv_py, '-B', 'scripts/build_rust_terminal.py',
        '--source', source, '--version', version, '--toolchain', tc, '--target', target,
        '--cargo', tc_bin / 'cargo', '--rustc', tc_bin / 'rustc',
        '--msrv-cargo', msrv_bin / 'cargo', '--msrv-rustc', msrv_bin / 'rustc',
        '--lane-mode', 'sequential',
        '--cache-dir', work / 'release-cache',
        '--output', work / 'rust-package',
        '--core-directory', work / 'core',
        '--relay-dir', work / 'relays',
        '--project-license', source / 'rust/PROJECT-NOTICE.txt',
        '--linker', clang, '--macos-sdk', sdk,
        '--macos-deployment-target', minos,
        '--macos-reviewed-pins', reviewed,
        '--update-public-key', work / 'inputs/update-public.pub',
    ]
    for name in BINS:
        rust_argv += ['--bin', name]
    run('rust', rust_argv, 10800, environment=build_env)

    run('portable', [
        venv_py, '-B', 'scripts/build_macos_release.py',
        '--rust-package', work / 'rust-package', '--version', version, '--target', target,
        '--deployment-target', minos, '--commit', commit,
        '--output', work / 'archives',
        '--update-public-key', work / 'inputs/update-public.pub', '--await-signature',
    ], 1800, environment=build_env)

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
        compat = bundle / 'macos-compatibility.json'
        if compat.is_file():
            shutil.copyfile(compat, private / 'macos-compatibility.json')
            c = json.loads(compat.read_text(encoding='utf-8'))
            facts['macos_compatibility'] = {k: c.get(k) for k in ('schema', 'target', 'deployment_target', 'macho_count')}
    call('archive', publish)

    built = ok
    qroot = pathlib.Path(tempfile.mkdtemp(prefix='q090-', dir='/private/tmp'))
    os.chmod(qroot, 0o700)
    (qroot / 't').mkdir(mode=0o700)
    qa = clean(os.environ)
    test_env = dict(build_env)
    test_env.pop('STACKBITE_STATE_DIR', None)
    test_env.pop('STACKBITE_RELEASE_COMMIT', None)
    test_env['TMPDIR'] = str(qroot / 't')
    test_env['PATH'] = f"{tc_bin}:{build_env['PATH']}"
    test_env['RUSTC'] = str(tc_bin / 'rustc')
    checks = [
        ('lifecycle-single', [venv_py, '-B', 'scripts/qa/lifecycle_regression.py', '--bundle', bundle,
                              '--qa-root', qroot / 'ls', '--expect-commit', commit, '--expect-version', version], 3600, qa),
        ('lifecycle-update', [venv_py, '-B', 'scripts/qa/lifecycle_regression.py', '--bundle', bundle,
                              '--qa-root', qroot / 'lu', '--expect-commit', commit, '--expect-version', version,
                              '--old-bundle', old_bundle], 3600, qa),
        ('smoke', [venv_py, '-B', 'scripts/qa/smoke/smoke.py', '--bundle', bundle,
                   '--root', qroot / 'sm', '--receipt', private / 'smoke.json'], 5400, qa),
        ('rust-unit-tests', [tc_bin / 'cargo', 'test', '--manifest-path', source / 'rust/Cargo.toml',
                             '--locked', '--target-dir', work / 'test-target',
                             '-p', 'stackbite-terminal-daemon', '-p', 'stackbite-terminal-surface',
                             '-p', 'stackbite-terminal-tui-shell', '-p', 'stackbite-management', '--lib', '--', '--test-threads=4'], 1800, test_env),
    ]
    for name, argv, timeout, check_env in checks:
        ok = built
        run(name, argv, timeout, environment=check_env)
    ok = built and all(item['status'] == 'passed' for item in steps)

    for tag, sub in (('ls', 'result.json'), ('lu', 'result.json')):
        r = qroot / tag / sub
        if r.is_file():
            shutil.copyfile(r, private / f'lifecycle-{tag}.json')
    if built and not ok:
        for log in sorted(qroot.rglob('*.log')):
            try:
                if log.is_file() and log.stat().st_size <= 1 << 20:
                    dest = private / 'qa' / log.relative_to(qroot)
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(log, dest)
            except OSError:
                pass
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
                python=sys.version.split()[0], machine=platform.machine())
    summary = dict(schema='stackbite.macrel.public-summary.v1', platform=plat, target=target, source_commit=commit,
                   version=version, toolchain=tc, msrv=msrv, deployment_target=minos, host=host,
                   steps=steps, passed=ok, **facts)
    (public / 'public-summary.json').write_text(json.dumps(summary, indent=2) + '\n', encoding='utf-8')
    print('summary', json.dumps(summary), flush=True)
    return 0 if ok else 1


def openssl():
    for candidate in ('/opt/homebrew/opt/openssl@3/bin/openssl', '/usr/local/opt/openssl@3/bin/openssl',
                      shutil.which('openssl')):
        if candidate and os.path.isfile(candidate):
            ver = subprocess.run([candidate, 'version'], capture_output=True, text=True).stdout
            if ver.startswith('OpenSSL 3.'):
                return candidate
    return None


def mode_seal():
    private, public, _ = roots()
    public.mkdir(mode=0o700, exist_ok=True)
    if not private.is_dir():
        print('diagnostics=absent')
        return 0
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
                if size > KEEP and path.parent.name != 'release':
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
    except Exception as error:
        print('macrel=internal_error', type(error).__name__)
        sys.exit(2)
