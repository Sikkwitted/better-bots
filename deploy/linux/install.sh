#!/usr/bin/env bash
# Fresh-machine Linux installer: Debian/Ubuntu/Mint, Fedora, Arch and openSUSE
# families. On a computer that already has it, this updates the app and keeps
# everything of yours: bots, chats, memory, files, settings and keys.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Memory runs on the built-in SQLite store. Hindsight is an opt-in extra, and
# everything it adds carries a Better Bots name so an existing Hindsight or
# PostgreSQL on this computer is left alone.
CHECK_ONLY=0
WITH_HINDSIGHT=0
HINDSIGHT_PORT=8888
# Better Bots runs on its own copy of Node, so the computer's Node and npm are
# never replaced. It sits under /usr because bots' sandboxes can see /usr.
NODE_VERSION=22.24.0
NODE_SHA256=041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463
NODE_DIR=/usr/local/lib/better-bots-node
APP_DIR=/opt/better-bots
STATE_DIR=/var/lib/better-bots
UNIT=/etc/systemd/system/better-bots.service
# The version an update replaced, kept until the next update.
PREVIOUS_DIR=/opt/better-bots-previous
# In full: some distributions leave /usr/local/bin out of sudo's path.
BACKUP=/usr/local/bin/better-bots-backup
UPDATE=0
NEW_DIR=
# How far the install got, which decides what a failure undoes.
STAGE=checks
WORK_DIR=

usage() { echo 'Usage: bash install.sh [--check] [--with-hindsight [--hindsight-port PORT]]' >&2; }

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --check) CHECK_ONLY=1 ;;
      --with-hindsight) WITH_HINDSIGHT=1 ;;
      --replace-node) ;; # Accepted for older instructions; Node is no longer replaced.
      --hindsight-port) [ $# -ge 2 ] || { usage; return 1; }; HINDSIGHT_PORT="$2"; shift ;;
      *) usage; return 1 ;;
    esac
    shift
  done
  [[ "$HINDSIGHT_PORT" =~ ^[0-9]+$ ]] && [ "$HINDSIGHT_PORT" -ge 1024 ] && [ "$HINDSIGHT_PORT" -le 65535 ] && [ "$HINDSIGHT_PORT" -ne 4173 ] || {
    echo "Not a usable Hindsight port: $HINDSIGHT_PORT" >&2; return 1;
  }
}

# Bots work without asking. Say so, and install only after a typed yes.
# BETTER_BOTS_ACCEPT_AUTONOMY=yes answers for an unattended install.
confirm_autonomy() {
  cat <<'EOF'

  Better Bots bots work on their own.

  Give a bot a task and it keeps working until the task is done. It uses the
  tools on the computer Better Bots is installed on without asking you first.
  If that's this computer, that means your files, your apps and your accounts:
  bots can read and change files, run commands, use the internet, and send,
  post, delete, pay and change passwords with the accounts you connect.

  Install it only on a computer you're comfortable letting bots use, and keep
  backups. To make bots ask first, open App settings > Permissions and choose Ask.

EOF
  [ "${BETTER_BOTS_ACCEPT_AUTONOMY:-}" != yes ] || return 0
  if ! { : < /dev/tty; } 2>/dev/null; then
    echo 'There is no terminal to answer on. To install anyway, run with BETTER_BOTS_ACCEPT_AUTONOMY=yes.' >&2
    return 1
  fi
  local answer
  read -r -p '  Type yes to install: ' answer < /dev/tty
  [ "$answer" = yes ] || { echo 'Not installed.' >&2; return 1; }
}

# Prints which package manager family this distribution belongs to.
detect_family() {
  (
    ID='' ID_LIKE='' PRETTY_NAME=''
    . "${1:-/etc/os-release}"
    for name in $ID $ID_LIKE; do
      case "$name" in
        rhel|centos) break ;; # Their repositories lack the agent desktop's packages.
        debian|ubuntu) echo debian; exit 0 ;;
        fedora) echo fedora; exit 0 ;;
        arch) echo arch; exit 0 ;;
        suse|opensuse*) echo suse; exit 0 ;;
      esac
    done
    echo "${PRETTY_NAME:-This Linux distribution} is not supported yet. Better Bots installs on Debian, Ubuntu, Linux Mint, Fedora, Arch, openSUSE and distributions based on them." >&2
    exit 1
  )
}

# An app this installer put here, whole enough to update. A server set up from a
# checkout (deploy/bootstrap.sh) has its own update command and is not one.
installed() {
  [ -f "$APP_DIR/BUILD.json" ] && [ -f "$APP_DIR/src/server.js" ] && [ ! -L "$APP_DIR" ] && [ ! -e "$APP_DIR/.git" ] &&
    [ -d "$STATE_DIR" ] && [ -f "$UNIT" ] && [ -x "$NODE_DIR/bin/node" ] && getent passwd better-bots >/dev/null
}

check_platform() {
  [ "$(uname -s)" = Linux ] || { echo 'This installer is for Linux.' >&2; return 1; }
  [ "$(uname -m)" = x86_64 ] || { echo 'This package targets 64-bit Intel/AMD computers.' >&2; return 1; }
  FAMILY=$(detect_family "${1:-/etc/os-release}") || return 1
  [ ! -e /run/ostree-booted ] || { echo 'Image-based systems (Silverblue, Kinoite, Bazzite) are not supported: their system folders are read-only.' >&2; return 1; }
  [ -L /bin ] && [ -L /lib ] || { echo "This system keeps /bin and /lib apart from /usr, which the bots' sandbox does not support. Upgrade to a newer release." >&2; return 1; }
  if [ "${WITH_HINDSIGHT:-0}" = 1 ] && ! ( . "${1:-/etc/os-release}"; [ "${UBUNTU_CODENAME:-}" = noble ] ); then
    echo '--with-hindsight needs Ubuntu 24.04 or Linux Mint 22 (it uses their PostgreSQL 16). Without it, memory works on the built-in SQLite store.' >&2; return 1
  fi
  [ -d /run/systemd/system ] || { echo 'A running systemd is required.' >&2; return 1; }
  if installed; then
    [ "${WITH_HINDSIGHT:-0}" = 0 ] || { echo 'An update keeps the memory you have. --with-hindsight is only for a new installation.' >&2; return 1; }
    UPDATE=1
    return 0
  fi
  local items=(/opt/better-bots /var/lib/better-bots /etc/better-bots.env /etc/systemd/system/better-bots.service
    /etc/systemd/system/better-bots.service.d /usr/local/bin/better-bots-open /usr/local/bin/better-bots-backup
    /usr/share/applications/better-bots.desktop "$NODE_DIR")
  local accounts=(better-bots) units=(better-bots) ports=(4173)
  if [ "${WITH_HINDSIGHT:-0}" = 1 ]; then
    items+=(/opt/better-bots-hindsight /var/lib/better-bots-hindsight /etc/systemd/system/better-bots-hindsight.service)
    accounts+=(better-bots-hindsight); units+=(better-bots-hindsight); ports+=("${HINDSIGHT_PORT:-8888}")
  fi
  for item in "${items[@]}"; do
    [ ! -e "$item" ] && [ ! -L "$item" ] || { echo "Existing installation path: $item. Left unchanged." >&2; return 1; }
  done
  for account in "${accounts[@]}"; do
    if getent passwd "$account" >/dev/null; then echo "Existing $account account; manual review required." >&2; return 1; fi
  done
  for unit in "${units[@]}"; do
    local state
    state=$(systemctl show "$unit.service" --property=LoadState --value) || { echo 'systemd is not answering. If this computer just started, wait a moment and try again.' >&2; return 1; }
    [ "$state" = not-found ] || { echo "Existing $unit service; left unchanged." >&2; return 1; }
  done
  command -v python3 >/dev/null || { echo 'Python 3 is required. Install python3 with your package manager.' >&2; return 1; }
  python3 - "${ports[@]}" <<'PY'
import socket, sys
for port in map(int, sys.argv[1:]):
    with socket.socket() as sock:
        # As Node does: closed connections in TIME_WAIT must not count as in use;
        # a listener still blocks the bind.
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try: sock.bind(('127.0.0.1', port))
        except OSError: raise SystemExit(f'Port {port} is already in use; nothing installed.')
PY
}

install_hindsight() {
  # PostgreSQL may already be here for something else. Better Bots gets its own
  # role and database in the 16/main cluster, on whatever port that cluster uses.
  useradd --system --home /var/lib/better-bots-hindsight --shell /usr/sbin/nologin better-bots-hindsight
  install -d -o better-bots-hindsight -g better-bots-hindsight -m 0750 /var/lib/better-bots-hindsight /var/lib/better-bots-hindsight/hf /var/lib/better-bots-hindsight/flashrank
  install -d -m 0755 /opt/better-bots-hindsight
  python3 -m venv /opt/better-bots-hindsight/venv
  /opt/better-bots-hindsight/venv/bin/pip install 'hindsight-api-slim[local-onnx]==0.9.2' 'flashrank==0.2.10'
  chmod -R go=rX /opt/better-bots-hindsight/venv
  systemctl enable --now postgresql@16-main.service
  local pg_port
  pg_port=$(pg_conftool -s 16 main show port)
  pg_isready -h 127.0.0.1 -p "$pg_port"
  python3 /opt/better-bots/configure-memory.py "$HINDSIGHT_PORT" "$pg_port"
  cat > /etc/systemd/system/better-bots-hindsight.service <<'UNIT'
[Unit]
Description=Better Bots Hindsight memory
After=network-online.target postgresql@16-main.service
Wants=network-online.target
Requires=postgresql@16-main.service
[Service]
User=better-bots-hindsight
Group=better-bots-hindsight
WorkingDirectory=/var/lib/better-bots-hindsight
EnvironmentFile=/var/lib/better-bots-hindsight/hindsight.env
ExecStart=/opt/better-bots-hindsight/venv/bin/hindsight-api
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/better-bots-hindsight
[Install]
WantedBy=multi-user.target
UNIT
  chmod 644 /etc/systemd/system/better-bots-hindsight.service
  BACKUP_ENV="BETTER_BOTS_BACKUP_DATABASE=better_bots_hindsight BETTER_BOTS_BACKUP_PGPORT=$pg_port"
  systemctl daemon-reload
  systemctl enable --now better-bots-hindsight
  printf 'Waiting for memory startup; the first run downloads embedding and reranking models'
  local ready=0
  for _ in $(seq 1 120); do
    if curl -fsS --max-time 3 "http://127.0.0.1:$HINDSIGHT_PORT/health" >/dev/null 2>&1; then ready=1; break; fi
    printf '.'
    sleep 5
  done
  printf '\n'
  [ "$ready" -eq 1 ] || { echo 'Memory startup failed. Inspect: journalctl -u better-bots-hindsight' >&2; exit 1; }
}

# The browser bots use. A snap cannot run under the hardened service, and only
# programs under /usr are visible in a bot's sandbox.
native_browser() {
  local name path
  for name in firefox firefox-esr; do
    path="${1:-/usr/bin}/$name"
    [ -x "$path" ] || continue
    case "$(readlink -f "$path")" in /snap/*|*/usr/bin/snap) continue ;; esac
    if [ "$(head -c 2 "$path" | tr -d '\0')" = '#!' ] && grep -q '/snap/' "$path"; then continue; fi
    echo "$name"; return 0
  done
  return 1
}

apt_has() { apt-cache policy "$1" 2>/dev/null | grep -q 'Candidate: [^(]'; }

# Ubuntu's own firefox package is only a snap. Mozilla's repository has a real
# one; the pin limits that repository to firefox-esr so nothing else changes.
add_mozilla_repository() {
  local key=/etc/apt/keyrings/better-bots-mozilla.asc
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL --retry 3 https://packages.mozilla.org/apt/repo-signing-key.gpg -o "$WORK_DIR/mozilla.asc"
  gpg --homedir "$WORK_DIR" --show-keys --with-colons "$WORK_DIR/mozilla.asc" 2>/dev/null \
    | grep -q '^fpr:*35BAA0B33E9EB396F59CA838C0BA5CE6DC6315A3:' || { echo "Mozilla's signing key is not the expected one." >&2; exit 1; }
  install -m 644 "$WORK_DIR/mozilla.asc" "$key"
  echo "deb [signed-by=$key] https://packages.mozilla.org/apt mozilla main" > /etc/apt/sources.list.d/better-bots-mozilla.list
  printf 'Package: *\nPin: origin packages.mozilla.org\nPin-Priority: -1\n\nPackage: firefox-esr\nPin: origin packages.mozilla.org\nPin-Priority: 500\n' \
    > /etc/apt/preferences.d/better-bots-mozilla
  chmod 644 /etc/apt/sources.list.d/better-bots-mozilla.list /etc/apt/preferences.d/better-bots-mozilla
  apt-get update
}

# True when the kernel lets only AppArmor-approved programs create user
# namespaces, as Ubuntu 24.04 and later do.
userns_restricted() { [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]; }

install_packages() {
  local packages
  case "$FAMILY" in
    debian)
      export DEBIAN_FRONTEND=noninteractive
      packages=(ca-certificates curl gnupg bubblewrap poppler-utils xvfb x11vnc xdotool scrot
        fluxbox pcmanfm xterm dbus-x11 fonts-dejavu-core xdg-utils python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1)
      ! userns_restricted || packages+=(apparmor)
      [ "$WITH_HINDSIGHT" = 0 ] || packages+=(python3-venv python3-pip postgresql-16 postgresql-16-pgvector)
      # Someone else's broken repository should not stop this install.
      apt-get update || echo 'Some package lists did not refresh; continuing.' >&2
      apt-get install -y "${packages[@]}"
      if ! native_browser >/dev/null; then
        apt_has firefox-esr || add_mozilla_repository
        apt-get install -y firefox-esr
      fi ;;
    fedora)
      packages=(ca-certificates curl bubblewrap poppler-utils xorg-x11-server-Xvfb x11vnc xdotool scrot fluxbox pcmanfm
        xterm dbus-daemon dejavu-sans-fonts dejavu-sans-mono-fonts xdg-utils python3-gobject gtk3 webkit2gtk4.1)
      native_browser >/dev/null || packages+=(firefox)
      dnf install -y "${packages[@]}" ;;
    arch)
      packages=(ca-certificates curl bubblewrap poppler xorg-server-xvfb x11vnc xdotool scrot fluxbox pcmanfm
        xterm dbus ttf-dejavu xdg-utils python-gobject gtk3 webkit2gtk-4.1)
      native_browser >/dev/null || packages+=(firefox)
      # Never refresh the lists alone: installing against newer lists without a
      # full upgrade can break an Arch system. Upgrading is the owner's decision.
      pacman -S --needed --noconfirm "${packages[@]}" || {
        echo 'pacman could not install the packages, usually because the system is behind. Run: sudo pacman -Syu   then install again.' >&2; exit 1; } ;;
    suse)
      packages=(ca-certificates curl bubblewrap poppler-tools xorg-x11-server-Xvfb x11vnc xdotool scrot fluxbox pcmanfm
        xterm dbus-1-daemon dejavu-fonts xdg-utils python3-gobject python3-gobject-Gdk typelib-1_0-Gtk-3_0 typelib-1_0-WebKit2-4_1 imlib2-loaders)
      native_browser >/dev/null || packages+=(MozillaFirefox)
      zypper --non-interactive install --no-recommends "${packages[@]}" ;;
  esac
  BROWSER=$(native_browser) || { echo 'A Firefox that is not a snap is required for the agent desktop.' >&2; exit 1; }
}

fetch_node() {
  local name="node-v$NODE_VERSION-linux-x64"
  echo "Downloading Node $NODE_VERSION for Better Bots"
  curl -fsSL --retry 3 "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz" -o "$WORK_DIR/node.tar.gz"
  printf '%s  %s\n' "$NODE_SHA256" "$WORK_DIR/node.tar.gz" | sha256sum --check --quiet
  mkdir "$WORK_DIR/node"
  tar -xzf "$WORK_DIR/node.tar.gz" -C "$WORK_DIR/node" --strip-components=1 --no-same-owner
}

# Runs a command as the service account with the limits in better-bots.service
# that affect the bots' sandbox. The first argument is RestrictSUIDSGID.
as_service() {
  local suid="$1"; shift
  systemd-run --quiet --wait --pipe --property=User=better-bots --property=NoNewPrivileges=yes --property=ProtectSystem=strict \
    --property=ProtectHome=yes --property=PrivateTmp=yes --property=LockPersonality=yes --property=RestrictRealtime=yes \
    --property=SystemCallArchitectures=native --property=ProtectClock=yes --property=ProtectKernelModules=yes \
    --property=RestrictSUIDSGID="$suid" "$@"
}

# systemd refuses the openat2 system call under RestrictSUIDSGID. Some builds of
# bubblewrap 0.12 (Debian 13, Arch) cannot start without it; others fall back.
# Ask about the call, not today's bubblewrap: one that works now can stop working
# at its next security update, and then every bot command fails.
openat2_allowed() {
  as_service yes /usr/bin/python3 -I -c '
import ctypes, errno, os
libc = ctypes.CDLL(None, use_errno=True)
how = (ctypes.c_uint64 * 3)(os.O_PATH, 0, 0)
opened = libc.syscall(437, -100, b"/usr", how, ctypes.sizeof(how))
raise SystemExit(opened < 0 and ctypes.get_errno() == errno.ENOSYS)'
}

# Puts this package and its dependencies in the folder given. Dependencies install as
# the service account in a temporary build folder, never run npm package hooks as root.
put_app() {
  local build="$WORK_DIR/build"
  cp -R "$ROOT/." "$1/"
  chown -R root:root "$1"
  chmod -R u=rwX,go=rX "$1"
  chmod 711 "$WORK_DIR"
  install -d -o better-bots -g better-bots -m 0700 "$build"
  install -o better-bots -g better-bots -m 0644 "$1"/package{,-lock}.json "$build/"
  (cd "$build" && runuser -u better-bots -- env HOME="$build" PATH="$NODE_DIR/bin:/usr/bin:/bin" npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  cp -R "$build/node_modules" "$1/node_modules"
  chown -R root:root "$1/node_modules"
  chmod -R u=rwX,go=rX "$1/node_modules"
}

relabel() {
  # Fedora's SELinux decides what a service may run from these labels.
  if command -v restorecon >/dev/null; then restorecon -RF "$@"; fi
}

# Answering once is not enough: a service that keeps crashing also answers for a moment.
wait_until_ready() {
  local code pid
  for _ in $(seq 1 30); do
    # /healthz is the token-free liveness route; everything under /api wants the console token.
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:4173/healthz || true)
    if [ "$code" = 200 ] || [ "$code" = 503 ]; then
      pid=$(systemctl show better-bots.service --property=MainPID --value)
      sleep 4
      if [ "$pid" != 0 ] && [ "$(systemctl show better-bots.service --property=MainPID --value)" = "$pid" ]; then return 0; fi
    fi
    sleep 2
  done
  echo 'App startup failed. Inspect: journalctl -u better-bots' >&2
  return 1
}

write_launcher() {
# The app opens in its own window, signed in with the saved login link, and starts
# Better Bots first if it is not running.
cat > /usr/local/bin/better-bots-open <<'LAUNCH'
#!/bin/sh
exec /usr/bin/python3 -I /opt/better-bots/window.py "$@"
LAUNCH
chmod 755 /usr/local/bin/better-bots-open
cat > /usr/share/applications/better-bots.desktop <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Better Bots
GenericName=AI team
Comment=Create your own agents and workflows
Keywords=bots;agents;AI;assistant;
Exec=/usr/local/bin/better-bots-open
Icon=/opt/better-bots/icon.png
StartupWMClass=better-bots
StartupNotify=true
Terminal=false
Categories=Utility;
Actions=ask;

[Desktop Action ask]
Name=Quick ask
Exec=/usr/local/bin/better-bots-open --ask
DESKTOP
chmod 644 /usr/share/applications/better-bots.desktop
if command -v update-desktop-database >/dev/null; then update-desktop-database -q /usr/share/applications || true; fi
}

# Everything slow happens beside the running app. It then stops only for the backup
# and the swap, and `finish` puts the old version back if the new one does not start.
update_app() {
  STAGE=update-prepare
  NEW_DIR=$(mktemp -d "$(dirname "$APP_DIR")/.better-bots-new.XXXXXX")
  put_app "$NEW_DIR"
  local new_node=0
  if [ "$("$NODE_DIR/bin/node" --version)" != "v$NODE_VERSION" ]; then
    new_node=1
    fetch_node
    chown -R root:root "$WORK_DIR/node"
    chmod -R u=rwX,go=rX "$WORK_DIR/node"
  fi
  cp -p "$UNIT" "$WORK_DIR/unit.previous"
  STAGE=update-stopped
  systemctl stop better-bots
  echo 'Backing up your bots, chats and settings'
  "$BACKUP"
  rm -rf -- "$PREVIOUS_DIR"
  STAGE=update-swapped
  mv "$APP_DIR" "$PREVIOUS_DIR"
  mv "$NEW_DIR" "$APP_DIR"
  if [ "$new_node" = 1 ]; then
    mv "$NODE_DIR" "$WORK_DIR/node.previous"
    mv "$WORK_DIR/node" "$NODE_DIR"
  fi
  install -m 644 "$APP_DIR/deploy/better-bots.service" "$UNIT"
  relabel "$APP_DIR" "$NODE_DIR"
  systemctl daemon-reload
  systemctl start better-bots
  wait_until_ready
  STAGE=updated
}

# Undoes the swap. Your data is never rolled back: the backup made before it is there
# if the older version cannot read something.
restore_previous() {
  echo 'The new version did not start, so the previous one is being put back.' >&2
  systemctl stop better-bots || true
  if [ -d "$PREVIOUS_DIR" ]; then
    rm -rf -- "$APP_DIR"
    mv "$PREVIOUS_DIR" "$APP_DIR"
  fi
  if [ -d "$WORK_DIR/node.previous" ]; then
    rm -rf -- "$NODE_DIR"
    mv "$WORK_DIR/node.previous" "$NODE_DIR"
  fi
  cp -p "$WORK_DIR/unit.previous" "$UNIT"
  systemctl daemon-reload || true
  systemctl start better-bots && wait_until_ready
}

# Runs however the installer ends. Until the service first starts, everything
# below was created by this run (check_platform found none of it), so removing
# it loses nothing and lets the next attempt start clean.
finish() {
  local code=$?
  trap - EXIT ERR
  if [ "$code" -ne 0 ]; then
    case "$STAGE" in
      update-prepare) echo 'Better Bots was not updated. Your current version is still running.' >&2 ;;
      update-stopped) systemctl start better-bots || true; echo 'Better Bots was not updated. Your current version was started again.' >&2 ;;
      update-swapped)
        if restore_previous; then echo 'Better Bots was not updated. Your previous version is running again.' >&2
        else echo 'The previous version did not start either. Your data is untouched. Inspect: journalctl -u better-bots' >&2; fi ;;
      updated) echo 'Better Bots was updated and is running, but a last step failed.' >&2 ;;
    esac
  fi
  [ -z "$NEW_DIR" ] || rm -rf -- "$NEW_DIR"
  [ -z "$WORK_DIR" ] || rm -rf -- "$WORK_DIR"
  [ "$code" -ne 0 ] || exit 0
  case "$STAGE" in
    packages) echo 'Nothing in Better Bots was changed. Packages added so far were kept; you can run the installer again.' >&2 ;;
    files)
      if [ "$WITH_HINDSIGHT" = 1 ]; then
        echo 'Installation stopped. Existing files were preserved; inspect the error before retrying.' >&2
      else
        rm -rf -- /opt/better-bots "$NODE_DIR" /var/lib/better-bots /etc/systemd/system/better-bots.service.d
        rm -f -- /etc/systemd/system/better-bots.service
        userdel better-bots 2>/dev/null || true
        groupdel better-bots 2>/dev/null || true
        systemctl daemon-reload || true
        echo 'Installation stopped and its files were removed; you can run the installer again.' >&2
      fi ;;
    started) echo 'Installation stopped after Better Bots first started. Its files were kept; inspect the error before retrying.' >&2 ;;
  esac
  exit "$code"
}

main() {
parse_args "$@"
check_platform
cd "$ROOT"
sha256sum --check --quiet SHA256SUMS
if [ "$CHECK_ONLY" = 1 ]; then
  echo 'Platform and package checks passed. Nothing installed.'
  exit 0
fi
if [ "$UPDATE" = 1 ]; then
  echo 'Better Bots is already installed, so this will update it. Your bots, chats, memory and settings stay.'
  echo 'It stops for a moment to back up; a bot that is working picks up again afterwards.'
else
confirm_autonomy || exit 1
fi
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null || { echo 'sudo is not installed. Run this installer as root instead.' >&2; exit 1; }
  echo 'Installing Better Bots requires administrator access.'
  exec sudo env BETTER_BOTS_ACCEPT_AUTONOMY=yes bash "$ROOT/install.sh" "$@"
fi
[ -w /usr ] || { echo 'The system folders on this computer are read-only, so Better Bots cannot be installed here.' >&2; exit 1; }
# Package managers build shared caches that every user must be able to read.
umask 022
trap 'echo "Failed at line $LINENO." >&2' ERR
trap finish EXIT
STAGE=packages
WORK_DIR=$(mktemp -d /var/tmp/better-bots-install.XXXXXX)
install_packages
umask 077
if [ "$UPDATE" = 1 ]; then
  update_app
  umask 022
  write_launcher
  printf '\nUpdated. If Better Bots is open, close its window and open it again.\n'
  printf 'Your data was backed up in /var/backups/better-bots, and the previous version is in %s.\n' "$PREVIOUS_DIR"
  return 0
fi
fetch_node

STAGE=files
useradd --system --user-group --home-dir /var/lib/better-bots --shell /usr/sbin/nologin better-bots
install -d -o better-bots -g better-bots -m 0750 /var/lib/better-bots
install -d -m 0755 /opt/better-bots
cp -R "$WORK_DIR/node" "$NODE_DIR"
chown -R root:root "$NODE_DIR"
chmod -R u=rwX,go=rX "$NODE_DIR"
put_app /opt/better-bots
relabel /opt/better-bots "$NODE_DIR" /var/lib/better-bots

# Keep the existing distro profile if provided. Never disable namespace
# restrictions system-wide; prove that the service account can use bwrap.
if userns_restricted; then
if [ ! -e /etc/apparmor.d/bwrap ]; then
  cat > /etc/apparmor.d/bwrap <<'AA'
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
AA
  chmod 644 /etc/apparmor.d/bwrap
fi
apparmor_parser -r /etc/apparmor.d/bwrap
fi
# Prove the sandbox starts under the same limits the service will have.
RESTRICT_SUID=yes
openat2_allowed || RESTRICT_SUID=no
as_service "$RESTRICT_SUID" /usr/bin/bwrap --unshare-user --unshare-pid --unshare-uts --unshare-ipc --unshare-net \
  --ro-bind /usr /usr --ro-bind /etc /etc --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin \
  --proc /proc --dev /dev --tmpfs /tmp /bin/true || {
  echo "The bots' sandbox (bubblewrap) cannot start here. The kernel may forbid user namespaces: check kernel.unprivileged_userns_clone and user.max_user_namespaces." >&2; exit 1; }

install -m 644 /opt/better-bots/deploy/better-bots.service /etc/systemd/system/better-bots.service
install -d -m 0755 /etc/systemd/system/better-bots.service.d
cat > /etc/systemd/system/better-bots.service.d/runtime.conf <<UNIT
[Service]
# Better Bots' own Node, and the browser this installer found.
ExecStart=
ExecStart=$NODE_DIR/bin/node src/server.js
Environment=PATH=/var/lib/better-bots/.local/bin:$NODE_DIR/bin:/usr/local/bin:/usr/bin:/bin
Environment=BETTER_BOTS_BROWSER=$BROWSER
UNIT
[ "$RESTRICT_SUID" = yes ] || cat >> /etc/systemd/system/better-bots.service.d/runtime.conf <<'UNIT'
# systemd refuses openat2 under RestrictSUIDSGID, and some bubblewrap 0.12 builds
# need it: with the limit on, every bot command fails there. NoNewPrivileges stays on.
RestrictSUIDSGID=no
UNIT
chmod 644 /etc/systemd/system/better-bots.service.d/runtime.conf
BACKUP_ENV=BETTER_BOTS_BACKUP_DATABASE=none
if [ "$WITH_HINDSIGHT" = 1 ]; then
  install_hindsight
else
  # The shared unit requires a memory engine; with SQLite there is nothing extra to run.
  printf '[Service]\n# Memory runs on the built-in SQLite store.\nEnvironment=BETTER_BOTS_REQUIRE_HINDSIGHT=0\n' \
    > /etc/systemd/system/better-bots.service.d/memory.conf
  chmod 644 /etc/systemd/system/better-bots.service.d/memory.conf
fi
systemctl daemon-reload
STAGE=started
systemctl enable --now better-bots
wait_until_ready
# The console always wants a token, kept where only the service can read it. The
# person who ran the installer gets their own copy of the login link.
LOGIN_SAVED=0
if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ] && [ -s /var/lib/better-bots/console-token ]; then
  USER_HOME=$(getent passwd "$SUDO_USER" | cut -d: -f6)
  printf 'http://127.0.0.1:4173/#token=%s\n' "$(cat /var/lib/better-bots/console-token)" \
    | runuser -u "$SUDO_USER" -- sh -c 'umask 077; mkdir -p "$1" && cat > "$1/console-url"' _ "$USER_HOME/.config/better-bots" \
    && LOGIN_SAVED=1
fi
write_launcher
# One backup command that already knows which memory store this install uses.
printf '#!/bin/sh\nexec env %s /opt/better-bots/deploy/backup.sh "$@"\n' "$BACKUP_ENV" > /usr/local/bin/better-bots-backup
chmod 755 /usr/local/bin/better-bots-backup
printf '\nInstalled. Open Better Bots from your application menu.\n'
[ "$LOGIN_SAVED" = 1 ] || printf 'Your login link: http://127.0.0.1:4173/#token=<the token in /var/lib/better-bots/console-token>\n'
printf 'Connect your models in App settings, then create your first agent.\n'
if [ "$WITH_HINDSIGHT" = 1 ]; then printf 'Memory: Hindsight on port %s.\n' "$HINDSIGHT_PORT"; else printf 'Memory: the built-in SQLite store.\n'; fi
printf 'Quick ask from anywhere: run  better-bots-open --set-shortcut  once, then press Ctrl+Alt+B.\n'
printf 'Back up with: sudo better-bots-backup\n'
printf 'Startup checks passed; memory retention/recall and backup restore are not yet verified.\n'

}
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
