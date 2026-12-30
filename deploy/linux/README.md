# Better Bots on Linux

One installer for **64-bit Intel/AMD** Debian, Ubuntu, Linux Mint, Fedora, Arch,
openSUSE and distributions based on them, with systemd. RHEL and its rebuilds and
image-based systems such as Silverblue are not supported. It needs internet access and an administrator
password. It installs Better Bots as a background service and adds **Better Bots**
to the application menu, which opens the app in its own window.

It ships no bots, workflows, credentials or chats. Avatar artwork is a
customization library, not a roster of installed bots.

## Building

From a checkout of this repository:

```sh
python3 tools/build-linux-release.py
```

This writes a self-extracting `better-bots-linux-x86_64.run`, a `.tar.gz` of the
same files, and checksums to `artifacts/linux-release/`. Each artifact contains a
`BUILD.json` that records the source revision it was built from.

## Installing

```sh
curl -fsSL https://raw.githubusercontent.com/Sikkwitted/better-bots/main/install.sh | bash
```

Installer options go after `bash -s --`, for example `bash -s -- --check`, which
checks the computer and installs nothing.

To use a package you built instead, open a terminal in the folder with the installer and run:

```sh
bash better-bots-linux-x86_64.run
```

Or extract the `.tar.gz`, open its folder in a terminal, and run `bash install.sh`.

The installer checks the computer and package before changing anything, asks for
administrator access, and installs the app, its own copy of Node.js, and the agent
desktop tools from your distribution. It adds **Better Bots** to the application menu. The app opens in
its own window, already signed in: the installer saves your login link in
`~/.config/better-bots/console-url`, readable only by you. Closing the window
leaves the service running, so your bots keep working. Opening the app starts the
service if it was stopped.

**Quick ask.** Run `better-bots-open --set-shortcut` once, then press **Ctrl+Alt+B**
anywhere: type what you want, press Enter, and get a notification when it is done.
GNOME and Cinnamon are set up for you; on other desktops the command prints the line
to add. In a browser, press **Ctrl+K** inside the app instead. If Better Bots runs on
a server, the desktop box works through an SSH tunnel to it, with that tunnel's login
link in `~/.config/better-bots/console-url`.

The Node.js and npm already on your computer are not changed. Ubuntu's own Firefox
is a snap, which the bots' desktop cannot use, so there the installer adds
Mozilla's package repository, limited to `firefox-esr`. Your Firefox and its icon stay
as they are, but typing `firefox` in a terminal then opens the ESR one.
On Arch the installer does not upgrade your system; if pacman cannot install the
packages, run `sudo pacman -Syu` first.

After installing, open **App settings → AI providers** to connect your own
models, then create a bot. ChatGPT subscription sign-in and `uvx`-based plugins
need the optional Codex and uv command-line tools, which this installer does not
install.

## Memory

Memory works out of the box on the built-in SQLite store: no database server, no
extra service and no extra port. A PostgreSQL or Hindsight you already run is
left alone.

Hindsight is optional, and this option needs Ubuntu 24.04 or Linux Mint 22. To add it, run the installer with `--with-hindsight` (and
`--hindsight-port PORT` if 8888 is taken). It installs PostgreSQL 16 if needed and
gives Better Bots its own `better-bots-hindsight` account and service and its own
`better_bots_hindsight` database in the existing 16/main cluster. Hindsight needs
a model for memory extraction: during installation, enter an OpenAI-compatible
endpoint, model ID and API key. This is separate from the models your bots use.
A local compatible model server works too; enter `local` as the key if it needs
no authentication. Keys are read without echo and saved in restricted service
files. The installer runs no paid inference.

## Paths

- App: `/opt/better-bots`
- Its Node.js: `/usr/local/lib/better-bots-node`
- Bots, settings, conversations and SQLite memory: `/var/lib/better-bots`
- With `--with-hindsight`: `/opt/better-bots-hindsight`, `/var/lib/better-bots-hindsight`
  and the PostgreSQL database `better_bots_hindsight`

The console and memory API listen only on this computer.

## Updating

Run the newer installer on the same computer. It finds the app and updates it: your
bots, chats, memory, files, settings and keys stay. The new version is prepared while
the old one runs. Then Better Bots stops for a moment, backs up to
`/var/backups/better-bots`, and starts the new version. If that does not start, the
previous version is put back. The version it replaced stays in
`/opt/better-bots-previous` until the next update. Close the app window and open it
again afterwards.

A server set up with `deploy/bootstrap.sh` is updated with its own command; see
[docs/operations.md](../../docs/operations.md). Anything else found at the
app's paths is left alone and the installer stops.

A new install that fails before Better Bots first starts removes its own files, so you
can run it again. After that point, or with Hindsight, it keeps them: inspect the
failure before trying again. The installer does not change your browser policies or
disable AppArmor globally.

## After installing

```sh
systemctl status better-bots --no-pager
journalctl -u better-bots --since today
sudo better-bots-backup
```

With Hindsight, add `better-bots-hindsight` to the `systemctl` and `journalctl`
commands. `better-bots-backup` saves your state and, with Hindsight, its database.
Backups are manual with this installer; no backup or consolidation timers are
installed. An archive alone does not prove recovery: test a restore. Stopping the
services keeps your data:

```sh
sudo systemctl stop better-bots        # and better-bots-hindsight, if installed
```

Local package tests do not prove that a fresh installation, provider inference,
memory retention and recall, or a restore works. To check memory, follow the
[memory contract](../../docs/MEMORY-CONTRACT.md). When reporting a problem, include
the failed step and relevant logs; never share credentials or private conversations.

Compatibility: https://linuxmint.com/rel_wilma.php
