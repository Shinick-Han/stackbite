#!/bin/sh
# StackBite 0.9.13, source commit c60e07f4d7cd14cedafb50767150cd0b5fb1c7eb.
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
    Darwin:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.13/stackbite-0.9.13-macos-arm64-c60e07f4d7cd.tar.gz'; expected='b425c7429f0685d68c0234f3710c1e971c1a8b8fd7e9ec839f9515d830b93645'; root='stackbite-0.9.13-macos-arm64-c60e07f4d7cd'; os=darwin ;;
    Darwin:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.13/stackbite-0.9.13-macos-x86_64-c60e07f4d7cd.tar.gz'; expected='9d090da2af2c9602bac91cd797ff680fbdfb904ce598cf45b0701ceec20e917d'; root='stackbite-0.9.13-macos-x86_64-c60e07f4d7cd'; os=darwin ;;
    Linux:x86_64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.13/stackbite-0.9.13-linux-x86_64-c60e07f4d7cd.tar.gz'; expected='1b7eb8d439b76615dab607bfb67e2cdd5f03e3b6528c786febfa7ebe75048b43'; root='stackbite-0.9.13-linux-x86_64-c60e07f4d7cd'; os=linux ;;
    Linux:aarch64|Linux:arm64) url='https://github.com/Shinick-Han/stackbite/releases/download/v0.9.13/stackbite-0.9.13-linux-arm64-c60e07f4d7cd.tar.gz'; expected='b800dd618b80a69db77a780b806c6b056380abe0ac4e402599e2ec0ab93387b0'; root='stackbite-0.9.13-linux-arm64-c60e07f4d7cd'; os=linux ;;
    *) echo 'StackBite supports macOS arm64/x86_64 and Linux x86_64/arm64.' >&2; exit 1 ;;
esac
[ -n "$url" ] || { echo 'This installer has no reviewed release pin for this architecture.' >&2; exit 1; }
stage=$(mktemp -d "${TMPDIR:-/tmp}/stackbite-install.XXXXXXXX")
cleanup() { rm -rf "$stage"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
printf 'Installing StackBite 0.9.13...\n'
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
