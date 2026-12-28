"""Installer tests run without sudo, apt, credentials, or system changes."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('memory_setup', ROOT / 'deploy/linux/configure-memory.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class InstallerTests(unittest.TestCase):
    def test_shell_syntax(self):
        subprocess.run(['bash','-n',str(ROOT/'deploy/linux/install.sh')], check=True)

    def test_readiness_probe_and_launcher_work_with_the_console_token(self):
        # /api answers 401 without the token, so a probe there fails every fresh install.
        script = (ROOT/'deploy/linux/install.sh').read_text()
        self.assertIn('http://127.0.0.1:4173/healthz', script)
        self.assertNotIn('127.0.0.1:4173/api/', script)
        self.assertIn('exec /usr/bin/python3 -I /opt/better-bots/window.py', script)
        self.assertIn('gir1.2-webkit2-4.1', script)

    def shell(self, script, *args, **kwargs):
        return subprocess.run(['bash', '-c', 'source "$1"; shift; ' + script, '_', str(ROOT/'deploy/linux/install.sh'), *args],
                              capture_output=True, text=True, **kwargs)

    def test_rejects_non_linux_before_sudo(self):
        result = self.shell('uname() { echo Darwin; }; check_platform')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('for Linux', result.stderr)

    def family(self, content):
        with tempfile.NamedTemporaryFile(mode='w') as release:
            release.write(content); release.flush()
            return self.shell('detect_family "$1"', release.name)

    def test_recognises_each_distribution_family(self):
        for content, family in {
            'ID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"\nUBUNTU_CODENAME=noble': 'debian',
            'ID=linuxmint\nID_LIKE="ubuntu debian"\nVERSION_ID="22.1"': 'debian',
            'ID=debian\nVERSION_ID="13"': 'debian',
            'ID=pop\nID_LIKE="ubuntu debian"': 'debian',
            'ID=fedora\nVERSION_ID=43': 'fedora',
            'ID=arch': 'arch',
            'ID=endeavouros\nID_LIKE=arch': 'arch',
            'ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"': 'suse',
        }.items():
            result = self.family(content)
            self.assertEqual((result.returncode, result.stdout.strip()), (0, family), content)

    def test_names_an_unsupported_distribution(self):
        for content in ['ID=alpine\nPRETTY_NAME="Some Linux"', 'ID=nixos\nPRETTY_NAME="Some Linux"',
                        'ID="rocky"\nID_LIKE="rhel centos fedora"\nPRETTY_NAME="Some Linux"']:
            result = self.family(content)
            self.assertNotEqual(result.returncode, 0, content)
            self.assertIn('Some Linux is not supported yet', result.stderr)

    def test_never_picks_a_snap_browser(self):
        with tempfile.TemporaryDirectory() as directory:
            def program(name, text):
                (Path(directory)/name).write_text(text); (Path(directory)/name).chmod(0o755)
            program('firefox', '#!/bin/sh\nexec /snap/bin/firefox "$@"\n')
            self.assertNotEqual(self.shell('native_browser "$1"', directory).returncode, 0)
            program('firefox-esr', '#!/bin/sh\nexec /usr/lib/firefox-esr/firefox-esr "$@"\n')
            self.assertEqual(self.shell('native_browser "$1"', directory).stdout.strip(), 'firefox-esr')
            program('firefox', '#!/bin/sh\nexec /usr/lib/firefox/firefox "$@"\n')
            self.assertEqual(self.shell('native_browser "$1"', directory).stdout.strip(), 'firefox')

    def test_relaxes_one_service_limit_only_where_it_breaks_the_sandbox(self):
        script = (ROOT/'deploy/linux/install.sh').read_text()
        self.assertIn('openat2_allowed || RESTRICT_SUID=no', script)
        self.assertIn('[ "$RESTRICT_SUID" = yes ] || cat >>', script)
        # The probe must keep matching the unit, or it passes where bots fail.
        probe = script[script.index('as_service() {'):script.index('openat2_allowed() {')]
        for line in (ROOT/'deploy/better-bots.service').read_text().splitlines():
            if line.startswith(('NoNew', 'Private', 'Protect', 'Lock', 'Restrict', 'SystemCall')):
                expected = 'RestrictSUIDSGID="$suid"' if line.startswith('RestrictSUIDSGID') else line
                self.assertIn('--property=' + expected, probe)

    def test_leaves_the_computers_node_alone(self):
        script = (ROOT/'deploy/linux/install.sh').read_text()
        self.assertNotIn('nodesource', script.lower())
        self.assertIn('sha256sum --check --quiet', script[script.index('fetch_node() {'):script.index('finish() {')])
        self.assertIn('ExecStart=$NODE_DIR/bin/node src/server.js', script)

    def test_curl_entry_point_downloads_and_runs_the_packaged_installer(self):
        # Piped to bash with no checkout around it, as the README's command does.
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory)/'source.tar.gz'
            stub = Path(directory)/'stub'
            (stub/'deploy/linux').mkdir(parents=True); (stub/'tools').mkdir()
            (stub/'deploy/linux/install.sh').write_text('')
            (stub/'tools/build-linux-release.py').write_text(
                'from pathlib import Path\n'
                'def export(*, archives=True):\n'
                '    out = Path(__file__).resolve().parents[1]/"artifacts/linux-release/better-bots-linux-x86_64"\n'
                '    out.mkdir(parents=True)\n'
                '    (out/"install.sh").write_text(\'echo "ran $*"; exit 7\')\n')
            subprocess.run(['tar', '-czf', str(archive), '-C', directory, 'stub'], check=True)
            env = {**os.environ, 'BETTER_BOTS_ARCHIVE_URL': archive.as_uri(), 'TMPDIR': directory}
            before = set(os.listdir(directory))
            result = subprocess.run(['bash', '-s', '--', '--check'], input=(ROOT/'install.sh').read_text(),
                                    capture_output=True, text=True, env=env, cwd=directory)
            self.assertIn('ran --check', result.stdout, result.stderr)
            self.assertEqual(result.returncode, 7, 'the installer decides the exit code')
            self.assertEqual(set(os.listdir(directory)), before, 'the download is cleaned up')

    def test_private_env_restricts_mode_preserves_literals_and_refuses_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            target=Path(directory)/'settings.env'
            import pwd
            account=pwd.getpwuid(os.getuid())
            with patch.object(module.os, 'fchown'):
                module.private_env(target, {'API_KEY':'test"quote\\slash$dollar%percent'}, account.pw_name)
                self.assertEqual(target.stat().st_mode & 0o777, 0o600)
                self.assertEqual(target.read_text(), 'API_KEY="test\\"quote\\\\slash$dollar%percent"\n')
                with self.assertRaises(FileExistsError):
                    module.private_env(target, {'API_KEY':'replacement'}, account.pw_name)

    def test_installs_only_after_the_autonomy_warning_is_accepted(self):
        def confirm(accept=None):
            env = {k: v for k, v in os.environ.items() if k != 'BETTER_BOTS_ACCEPT_AUTONOMY'}
            if accept is not None: env['BETTER_BOTS_ACCEPT_AUTONOMY'] = accept
            # No controlling terminal, as in CI: nobody is there to type yes.
            return subprocess.run(['bash', '-c', 'source "$1"; confirm_autonomy || exit 1', '_', str(ROOT/'deploy/linux/install.sh')],
                                  capture_output=True, text=True, env=env, stdin=subprocess.DEVNULL, start_new_session=True)
        refused = confirm()
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('without asking you first', refused.stdout)
        self.assertIn('BETTER_BOTS_ACCEPT_AUTONOMY=yes', refused.stderr)
        self.assertNotEqual(confirm('no').returncode, 0)
        accepted = confirm('yes')
        self.assertEqual(accepted.returncode, 0)
        self.assertIn('keeps working until the task is done', accepted.stdout)
        script = (ROOT/'deploy/linux/install.sh').read_text()
        self.assertLess(script.index('confirm_autonomy || exit 1'), script.index('exec sudo env BETTER_BOTS_ACCEPT_AUTONOMY=yes'),
                        'the warning comes before the password prompt, and the root pass does not ask again')

    def test_hindsight_is_opt_in_with_its_own_port(self):
        def parse(*args):
            script = 'source "$1"; shift; parse_args "$@" && echo "$WITH_HINDSIGHT $HINDSIGHT_PORT $CHECK_ONLY"'
            return subprocess.run(['bash', '-c', script, '_', str(ROOT/'deploy/linux/install.sh'), *args], capture_output=True, text=True)
        self.assertEqual(parse().stdout.split(), ['0', '8888', '0'])
        self.assertEqual(parse('--check').stdout.split(), ['0', '8888', '1'])
        self.assertEqual(parse('--with-hindsight', '--hindsight-port', '9888').stdout.split(), ['1', '9888', '0'])
        for args in (['--hindsight-port'], ['--hindsight-port', '80'], ['--hindsight-port', '4173'], ['--hindsight-port', '8x'], ['--force']):
            self.assertNotEqual(parse(*args).returncode, 0, args)

    def test_memory_ports_validated(self):
        self.assertEqual(module.port('5433'), '5433')
        for value in ['80', '70000', '54x', '']:
            with self.assertRaises(SystemExit): module.port(value)

    def test_env_control_characters_rejected(self):
        for value in ['line\nbreak','carriage\rreturn','null\0byte']:
            with self.assertRaises(ValueError): module.env_value(value)

    # Runs the real update and its real way back on a pretend computer: only systemd, npm,
    # the health check and file ownership are stand-ins.
    PRETEND = """
        T="$1"; APP_DIR=$T/app; STATE_DIR=$T/state; UNIT=$T/unit; PREVIOUS_DIR=$T/previous; NODE_DIR=$T/node; ROOT=$T/package; WORK_DIR=$T/work; BACKUP=better-bots-backup
        sleep() { :; }; seq() { echo 1; }; relabel() { :; }; chown() { :; }; getent() { :; }
        put_app() { cp -R "$ROOT/." "$1/"; [ "$FAIL" != npm ]; }
        fetch_node() { mkdir -p "$WORK_DIR/node/bin"; printf '#!/bin/sh\necho v%s\n' "$NODE_VERSION" > "$WORK_DIR/node/bin/node"; chmod +x "$WORK_DIR/node/bin/node"; }
        better-bots-backup() { echo "backup with $(cat "$T/running")" >> "$T/log"; cp -R "$STATE_DIR" "$T/backup"; [ "$FAIL" != backup ]; }
        systemctl() {
          case "$1" in
            stop) echo nothing > "$T/running" ;;
            start) cat "$APP_DIR/version" > "$T/running" ;;
            show) echo 7 ;;
          esac
        }
        curl() { if [ "$FAIL" = start ] && grep -q new "$T/running"; then echo 000; else echo 200; fi; }
        installed || exit 9
        trap finish EXIT
        update_app
    """

    def update(self, fail=''):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for folder in ('app/src', 'state', 'node/bin', 'package/deploy', 'previous', 'work'):
                (root/folder).mkdir(parents=True)
            for name, text in {'app/version': 'old', 'app/src/server.js': '', 'app/BUILD.json': '{}', 'state/bots': 'Remy', 'unit': 'old unit', 'running': 'old',
                               'previous/version': 'older', 'package/version': 'new', 'package/deploy/better-bots.service': 'new unit'}.items():
                (root/name).write_text(text)
            (root/'node/bin/node').write_text('#!/bin/sh\necho v1.0.0\n'); (root/'node/bin/node').chmod(0o755)
            result = self.shell(self.PRETEND, directory, env={**os.environ, 'FAIL': fail})
            read = lambda name: (root/name).read_text().strip() if (root/name).exists() else None
            left = sorted(p.name for p in root.glob('.better-bots-new.*'))
            node = subprocess.run([root/'node/bin/node'], capture_output=True, text=True).stdout.strip()
            return result, {'app': read('app/version'), 'running': read('running'), 'unit': read('unit'), 'node': node, 'bots': read('state/bots'),
                            'previous': read('previous/version'), 'log': read('log'), 'left': left, 'work': (root/'work').exists()}

    def test_update_swaps_the_app_and_keeps_your_bots(self):
        result, after = self.update()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual({k: after[k] for k in ('app', 'running', 'unit', 'bots', 'previous', 'left', 'work')},
                         {'app': 'new', 'running': 'new', 'unit': 'new unit', 'bots': 'Remy', 'previous': 'old', 'left': [], 'work': False})
        self.assertNotEqual(after['node'], 'v1.0.0')
        self.assertEqual(after['log'], 'backup with nothing', 'one backup, made while nothing was writing')

    def test_a_failed_update_leaves_the_old_version_running(self):
        for fail, said in (('npm', 'still running'), ('backup', 'started again'), ('start', 'running again')):
            result, after = self.update(fail)
            self.assertNotEqual(result.returncode, 0, fail)
            self.assertIn(said, result.stderr)
            self.assertEqual({k: after[k] for k in ('app', 'running', 'unit', 'node', 'bots', 'left', 'work')},
                             {'app': 'old', 'running': 'old', 'unit': 'old unit', 'node': 'v1.0.0', 'bots': 'Remy', 'left': [], 'work': False}, fail)

if __name__ == '__main__': unittest.main()
