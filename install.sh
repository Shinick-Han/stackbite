#!/bin/sh
# StackBite 0.13.2, source commit 22269d030131f9482627ddbc0d01235b4f82180d.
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
    Darwin:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.13.2/stackbite-0.13.2-macos-arm64-22269d030131.tar.gz'; expected='b2e65e58a23dcae5c4a4e3796a80526f58f8558045a2034604c941d3a71edba9'; root='stackbite-0.13.2-macos-arm64-22269d030131'; os=darwin ;;
    Darwin:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.13.2/stackbite-0.13.2-macos-x86_64-22269d030131.tar.gz'; expected='0a31860d049474b7cdfad6c8010a4e16d523f83590d341063fc75838977563ac'; root='stackbite-0.13.2-macos-x86_64-22269d030131'; os=darwin ;;
    Linux:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.13.2/stackbite-0.13.2-linux-x86_64-22269d030131.tar.gz'; expected='ecbe5341cddff6a2776e7c349f2ecdab773f4e4dcfe89d37d551e83a8d3bb08e'; root='stackbite-0.13.2-linux-x86_64-22269d030131'; os=linux ;;
    Linux:aarch64|Linux:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.13.2/stackbite-0.13.2-linux-arm64-22269d030131.tar.gz'; expected='d1ae13dc2ca617bc067102f5494284237b762d90e8405d77f680da5b65ab550a'; root='stackbite-0.13.2-linux-arm64-22269d030131'; os=linux ;;
    *) echo 'StackBite supports macOS arm64/x86_64 and Linux x86_64/arm64.' >&2; exit 1 ;;
esac
[ -n "$url" ] || { echo 'This installer has no reviewed release pin for this architecture.' >&2; exit 1; }
stage=$(mktemp -d "${TMPDIR:-/tmp}/stackbite-install.XXXXXXXX")
cleanup() { rm -rf "$stage"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
printf 'Installing StackBite 0.13.2...\n'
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
