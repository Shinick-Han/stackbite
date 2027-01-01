#!/bin/sh
# StackBite 0.13.13, source commit 07a69d54fe25d4abf76492ed82f1283998ef02e9.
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
    Darwin:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.13.13/stackbite-0.13.13-macos-arm64-07a69d54fe25.tar.gz'; expected='8f7d2a05f66687b8e90de446412e5ed9d3107452feb5c298729832bea2c5f4a4'; root='stackbite-0.13.13-macos-arm64-07a69d54fe25'; os=darwin ;;
    Darwin:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.13.13/stackbite-0.13.13-macos-x86_64-07a69d54fe25.tar.gz'; expected='3ed9190fa357a0d6e445c54230764a7a4df6aaa25c531d6e5bd03e4a82b12cd5'; root='stackbite-0.13.13-macos-x86_64-07a69d54fe25'; os=darwin ;;
    Linux:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.13.13/stackbite-0.13.13-linux-x86_64-07a69d54fe25.tar.gz'; expected='c6029c426c5596b1ee27a78a569db141a716ce7f0b93e8c7353f23efa3227d6c'; root='stackbite-0.13.13-linux-x86_64-07a69d54fe25'; os=linux ;;
    Linux:aarch64|Linux:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.13.13/stackbite-0.13.13-linux-arm64-07a69d54fe25.tar.gz'; expected='d7eea0727720f9d25347558c1d4427d02bdabf3064817cc806c6d2b84ab27c2e'; root='stackbite-0.13.13-linux-arm64-07a69d54fe25'; os=linux ;;
    *) echo 'StackBite supports macOS arm64/x86_64 and Linux x86_64/arm64.' >&2; exit 1 ;;
esac
[ -n "$url" ] || { echo 'This installer has no reviewed release pin for this architecture.' >&2; exit 1; }
stage=$(mktemp -d "${TMPDIR:-/tmp}/stackbite-install.XXXXXXXX")
cleanup() { rm -rf "$stage"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
printf 'Installing StackBite 0.13.13...\n'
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
resolved=$(command -v stackbite 2>/dev/null || true)
if [ -n "$resolved" ] && [ "$resolved" != "$launcher" ] && ! [ "$resolved" -ef "$launcher" ]; then
    printf 'Warning: "stackbite" on PATH runs %s, not the installed launcher %s.\n' "$resolved" "$launcher" >&2
    if { printf '%s\n' "$resolved"
         [ ! -L "$resolved" ] || readlink "$resolved" 2>/dev/null
         [ ! -f "$resolved" ] || head -c 4096 "$resolved" 2>/dev/null; } |
        LC_ALL=C grep -Eq '(^|[^[:alnum:]_.-])node_modules/stackbite/'; then
        printf 'That copy was installed by npm. Remove it with: npm uninstall -g stackbite && hash -r\n' >&2
    else
        printf 'Move %s earlier in PATH or remove %s.\n' "$HOME/.local/bin" "$resolved" >&2
    fi
fi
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
