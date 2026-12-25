#!/usr/bin/env bash
# Install Better Bots as an app on this computer. macOS and Linux (Debian,
# Ubuntu, Mint, Fedora, Arch, openSUSE and distributions based on them).
#
#   curl -fsSL https://raw.githubusercontent.com/Sikkwitted/better-bots/main/install.sh | bash
#   ./install.sh                  (from the top of a checkout)
#
# Piped from curl, it downloads the source first. Set BETTER_BOTS_REF to install
# another branch, tag or commit, or BETTER_BOTS_ARCHIVE_URL for another .tar.gz.
#
# macOS: deploy/macos/install.sh. Linux: packages the source exactly as a
# release and runs that package's installer (deploy/linux/install.sh), which
# asks for your administrator password. Extra arguments go to that installer;
# with curl, put them after `bash -s --`.
set -euo pipefail

need() {
  command -v "$1" >/dev/null || { echo "$1 is needed. Install it with your package manager, then run this again." >&2; exit 1; }
}

# Everything runs from main, called on the last line, so a download that is cut
# short does nothing.
main() {
  local root='' source="${BASH_SOURCE[0]:-}"
  if [ -n "$source" ] && [ -f "$source" ]; then root="$(cd "$(dirname "$source")" && pwd)"; fi
  case "$(uname -s)" in
    Darwin) ;;
    Linux) need python3 ;;
    *) echo "Better Bots installs on macOS and Linux. Windows is not supported yet." >&2; exit 1 ;;
  esac
  if [ -z "$root" ] || [ ! -f "$root/deploy/linux/install.sh" ]; then
    need curl; need tar
    DOWNLOAD="$(mktemp -d)"
    trap 'rm -rf -- "$DOWNLOAD"' EXIT
    root="$DOWNLOAD/source"
    mkdir "$root"
    echo "Downloading Better Bots"
    curl -fsSL --retry 3 "${BETTER_BOTS_ARCHIVE_URL:-https://github.com/Sikkwitted/better-bots/archive/${BETTER_BOTS_REF:-main}.tar.gz}" -o "$DOWNLOAD/source.tar.gz"
    tar -xzf "$DOWNLOAD/source.tar.gz" -C "$root" --strip-components=1
  fi
  if [ "$(uname -s)" = Darwin ]; then
    bash "$root/deploy/macos/install.sh" "$@"
    return
  fi
  if [ -n "${DOWNLOAD:-}" ]; then
    # GitHub records the commit in the archive's header.
    BETTER_BOTS_SOURCE_REVISION="$(python3 -I -c 'import sys, tarfile; print(tarfile.open(sys.argv[1]).pax_headers.get("comment", ""))' "$DOWNLOAD/source.tar.gz")"
    export BETTER_BOTS_SOURCE_REVISION
  fi
  python3 -I -c 'import runpy, sys; runpy.run_path(sys.argv[1])["export"](archives=False)' "$root/tools/build-linux-release.py"
  bash "$root/artifacts/linux-release/better-bots-linux-x86_64/install.sh" "$@"
}

main "$@"
