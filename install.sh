#!/bin/sh
# StackBite 0.9.12, source commit 1e97b6ebf9b742ba99f123547a27d26845809a54.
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
    Darwin:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.12/stackbite-0.9.12-macos-arm64-1e97b6ebf9b7.tar.gz'; expected='28b1986bba3ac39897a4531ad18e7b1e239d3275345286f3d34ec16d5f145105'; root='stackbite-0.9.12-macos-arm64-1e97b6ebf9b7'; os=darwin ;;
    Darwin:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.12/stackbite-0.9.12-macos-x86_64-1e97b6ebf9b7.tar.gz'; expected='f97c8c6a93a18303f4a0c8d17877e09da9f9422500fd178a4532779c1cc3f9da'; root='stackbite-0.9.12-macos-x86_64-1e97b6ebf9b7'; os=darwin ;;
    Linux:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.12/stackbite-0.9.12-linux-x86_64-1e97b6ebf9b7.tar.gz'; expected='2da0e29de1c11fc536f726d11d789a0b873dada3f7b5ffb83bc57c69c72b4909'; root='stackbite-0.9.12-linux-x86_64-1e97b6ebf9b7'; os=linux ;;
    Linux:aarch64|Linux:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.12/stackbite-0.9.12-linux-arm64-1e97b6ebf9b7.tar.gz'; expected='72983c8969ff38d7a2646ab2fd58f38fcc622a29fe9937afc027215c251c369b'; root='stackbite-0.9.12-linux-arm64-1e97b6ebf9b7'; os=linux ;;
    *) echo 'StackBite supports macOS arm64/x86_64 and Linux x86_64/arm64.' >&2; exit 1 ;;
esac
[ -n "$url" ] || { echo 'This installer has no reviewed release pin for this architecture.' >&2; exit 1; }
stage=$(mktemp -d "${TMPDIR:-/tmp}/stackbite-install.XXXXXXXX")
cleanup() { rm -rf "$stage"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
printf 'Installing StackBite 0.9.12...\n'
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
