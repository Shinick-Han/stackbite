#!/bin/sh
# StackBite 0.9.17, source commit fc534b8f6357f8f251cfe681f9afe9cad8a20bd7.
set -eu
run=yes
case "${1:-}" in
    '') ;;
    --no-run) run=no; shift ;;
    *) echo 'Usage: sh install.sh [--no-run]' >&2; exit 2 ;;
esac
[ "$#" -eq 0 ] || { echo 'Usage: sh install.sh [--no-run]' >&2; exit 2; }
[ -n "${HOME:-}" ] || { echo 'HOME must be set to install StackBite.' >&2; exit 1; }
case "$(uname -s):$(uname -m)" in
    Darwin:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.17/stackbite-0.9.17-macos-arm64-fc534b8f6357.tar.gz'; expected='520c88ee2d5e27d8b220f892086cc33385377ae88f45b1b154a3f433d17f7c11'; root='stackbite-0.9.17-macos-arm64-fc534b8f6357'; os=darwin ;;
    Darwin:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.17/stackbite-0.9.17-macos-x86_64-fc534b8f6357.tar.gz'; expected='b22cee3824b24b6373c620053e73dd2acf254ecf41d2812ac08d7f03d2e22f5b'; root='stackbite-0.9.17-macos-x86_64-fc534b8f6357'; os=darwin ;;
    Linux:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.17/stackbite-0.9.17-linux-x86_64-fc534b8f6357.tar.gz'; expected='23aa93c52151591105256bbd6c9d57f631b70454b9b9a7df0d5b6bed51c9b0eb'; root='stackbite-0.9.17-linux-x86_64-fc534b8f6357'; os=linux ;;
    Linux:aarch64|Linux:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.17/stackbite-0.9.17-linux-arm64-fc534b8f6357.tar.gz'; expected='a6742a7bb34a2a1c0caa5b12a52491126d022bf8539c8c07a1ac0282480f72b9'; root='stackbite-0.9.17-linux-arm64-fc534b8f6357'; os=linux ;;
    *) echo 'StackBite supports macOS arm64/x86_64 and Linux x86_64/arm64.' >&2; exit 1 ;;
esac
[ -n "$url" ] || { echo 'This installer has no reviewed release pin for this architecture.' >&2; exit 1; }
stage=$(mktemp -d "${TMPDIR:-/tmp}/stackbite-install.XXXXXXXX")
cleanup() { rm -rf "$stage"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
printf 'Installing StackBite 0.9.17...\n'
if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$stage/archive.tar.gz"
elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$stage/archive.tar.gz" "$url" || { echo 'StackBite archive download failed.' >&2; exit 1; }
else
    echo 'StackBite installation requires curl or wget.' >&2
    exit 1
fi
if [ "$os" = darwin ]; then
    actual=$(shasum -a 256 "$stage/archive.tar.gz")
else
    actual=$(sha256sum "$stage/archive.tar.gz")
fi
actual=${actual%% *}
[ "$actual" = "$expected" ] || { echo 'Archive SHA256 mismatch.' >&2; exit 1; }
tar -xzf "$stage/archive.tar.gz" -C "$stage"
if ! sh "$stage/$root/install.sh" > "$stage/install.log" 2>&1; then
    echo 'StackBite installation failed:' >&2
    tail -c 4096 "$stage/install.log" >&2
    exit 1
fi
launcher=$HOME/.local/bin/stackbite
case ":${PATH:-}:" in
    *:"$HOME/.local/bin":*) ;;
    *)
        profile=
        case "${SHELL:-}" in
            */zsh) profile=${ZDOTDIR:-$HOME}/.zshrc ;;
            */sh|*/dash) profile=$HOME/.profile ;;
            */bash)
                if [ "$os" = darwin ]; then
                    profile=$HOME/.bash_profile
                    for candidate in .bash_profile .bash_login .profile; do
                        if [ -f "$HOME/$candidate" ] && [ -r "$HOME/$candidate" ]; then
                            profile=$HOME/$candidate
                            break
                        fi
                    done
                else profile=$HOME/.bashrc; fi ;;
        esac
        if [ -n "$profile" ]; then
            line='export PATH="$HOME/.local/bin:$PATH" # StackBite'
            if grep -Fqx "$line" "$profile" 2>/dev/null || (printf '\n%s\n' "$line" >> "$profile") 2>/dev/null; then
                printf 'StackBite is on PATH in new shells (%s).\n' "$profile"
            else
                printf 'Run %s; add %s to your shell PATH for the short command.\n' "$launcher" "$HOME/.local/bin"
            fi
        else
            printf 'Run %s (add %s to PATH if desired).\n' "$launcher" "$HOME/.local/bin"
        fi ;;
esac
printf 'Installed StackBite: %s\n' "$launcher"
cleanup
trap - EXIT HUP INT TERM
if [ "$run" = yes ] && [ -t 1 ]; then
    printf 'Starting StackBite...\n'
    status=0
    if [ -t 0 ]; then
        "$launcher" || status=$?
    else
        exec 3<&1
        terminal=$(tty <&3)
        exec 3<&-
        "$launcher" < "$terminal" || status=$?
    fi
    if [ "$status" -ne 0 ]; then
        printf 'Stackbite installation succeeded, but automatic launch did not complete (exit code %s).\n' "$status" >&2
    fi
fi
