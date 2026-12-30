"""App window tests that need no GTK, display or running host."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('window', ROOT / 'deploy/linux/window.py')
window = importlib.util.module_from_spec(spec)
spec.loader.exec_module(window)


class WindowTests(unittest.TestCase):
    def test_navigation_accepts_only_app_origin_in_window(self):
        self.assertTrue(window.internal_url('http://127.0.0.1:4173/'))
        for uri in ('file:///etc/passwd', 'https://example.org', 'http://127.0.0.1:4173@evil.example', 'http://127.0.0.1:evil/', 'http://localhost:4173/'):
            self.assertFalse(window.internal_url(uri), uri)
        self.assertFalse(window.external_url('javascript:alert(1)'))
        self.assertTrue(window.external_url('https://example.org/login'))

    def test_opens_the_saved_login_link(self):
        with tempfile.TemporaryDirectory() as directory:
            saved = Path(directory) / 'console-url'
            saved.write_text('http://127.0.0.1:4173/#token=abc\n')
            self.assertEqual(window.login_url(saved), 'http://127.0.0.1:4173/#token=abc')

    def test_falls_back_to_the_console_without_a_usable_link(self):
        with tempfile.TemporaryDirectory() as directory:
            saved = Path(directory) / 'console-url'
            self.assertEqual(window.login_url(saved), 'http://127.0.0.1:4173/')
            # A tampered file must not send the signed-in window anywhere else.
            saved.write_text('https://evil.example/#token=abc\n')
            self.assertEqual(window.login_url(saved), 'http://127.0.0.1:4173/')

    def test_quick_ask_sends_the_token_to_this_computer_only(self):
        self.assertEqual(window.service('http://127.0.0.1:4190/#token=abc\n'), ('http://127.0.0.1:4190', 'abc'))
        for bad in ('https://evil.example/#token=abc', 'http://localhost:4173/#token=abc', 'http://127.0.0.1:4173@evil.example/#token=abc', 'http://127.0.0.1:4173/', 'http://127.0.0.1/#token=abc', ''):
            self.assertIsNone(window.service(bad), bad)

    def follow(self, *answers, patience=5):
        said, queue = [], list(answers)

        class Fake:
            def call(self, _method, _path):
                answer = queue.pop(0)
                if isinstance(answer, Exception):
                    raise answer
                return {'name': 'Riley', 'title': 'Find a deal', 'text': '$280', 'state': answer}
        ended = window.follow(Fake(), {'run_id': 'r'}, lambda *words: said.append(words), sleep=lambda _s: None, patience=patience)
        return ended, said, queue

    def test_one_notification_at_the_end_and_one_per_question(self):
        self.assertEqual(self.follow('working', 'done')[:2], ('done', [('Riley finished', 'Find a deal\n$280')]))
        self.assertEqual([title for title, _ in self.follow('needs_you', 'needs_you', 'working', 'needs_you', 'failed')[1]],
                         ['Riley needs your OK', 'Riley needs your OK', 'Riley couldn’t finish'])
        self.assertEqual(self.follow('stopped')[:2], ('stopped', []), 'you stopped it yourself')

    def test_sleep_or_a_restart_does_not_lose_the_answer(self):
        self.assertEqual(self.follow(OSError(), OSError(), 'working', OSError(), 'done')[0], 'done')
        self.assertIsNone(self.follow(*[OSError()] * 9)[0], 'but it does not wait forever')
        self.assertEqual(self.follow(window.Refused('gone'), 'done')[1], [])

    def test_shortcut_is_added_beside_yours_and_never_over_them(self):
        for desktop, schema, key, theirs, other in (
                ('ubuntu:GNOME', 'org.gnome.settings-daemon.plugins.media-keys', 'custom-keybindings', '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/custom0/', "'<Super>t'"),
                ('X-Cinnamon', 'org.cinnamon.desktop.keybindings', 'custom-list', 'custom0', "['<Super>t']")):
            store = {(schema, key): repr([theirs])}

            def run(action, where, name, value=None):
                if action == 'set':
                    store[(where, name)] = value
                return store.get((where, name), other)
            self.assertIn('Ctrl+Alt+B', window.set_shortcut(desktop, run))
            entries = window.as_list(store[(schema, key)])
            self.assertEqual((len(entries), entries[0]), (2, theirs))
            window.set_shortcut(desktop, run)
            self.assertEqual(len(window.as_list(store[(schema, key)])), 2, 'running it again adds nothing')
            taken = {(schema, key): repr([theirs])}

            def busy(action, where, name, value=None):
                self.assertEqual(action, 'get', 'nothing is written over a shortcut in use')
                return taken.get((where, name), "'<Control><Alt>b'")
            self.assertIn('already', window.set_shortcut(desktop, busy))
        self.assertIn('bind = CTRL ALT, B', window.set_shortcut('Hyprland', None))
        self.assertEqual(window.as_list('@as []'), [])

    def test_a_download_never_overwrites_and_stays_in_its_folder(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            names = []
            for _ in range(3):
                target = window.free_name(folder, 'report.md')
                target.write_text('x')
                names.append(target.name)
            self.assertEqual(names, ['report.md', 'report (2).md', 'report (3).md'])
            for sneaky in ('../../.bashrc', '/etc/passwd', '..\\..\\x', '..', ''):
                self.assertEqual(window.free_name(folder, sneaky).parent, folder, sneaky)

    def test_opening_the_app_starts_it_when_it_is_stopped(self):
        def computer(load, active, starts=True):
            calls = []
            def run(*args):
                calls.append(args)
                if args[0] == 'show':
                    return 0, f'LoadState={load}\nActiveState={active}\n'
                return (0 if starts else 1), ''
            return calls, window.start_if_stopped(run)
        for stopped in ('inactive', 'failed'):
            calls, problem = computer('loaded', stopped)
            self.assertEqual((calls[-1], problem), (('start', 'better-bots.service'), None))
        # Running, starting, or stopping for an update: hands off.
        for busy in ('active', 'activating', 'deactivating'):
            calls, problem = computer('loaded', busy)
            self.assertEqual((len(calls), problem), (1, None), busy)
        # Refused password: say what to do, not "Starting" for ever.
        self.assertIn('sudo systemctl start better-bots', computer('loaded', 'inactive', starts=False)[1])
        calls, problem = computer('not-found', 'inactive')
        self.assertEqual(len(calls), 1)
        self.assertIn('another computer', problem[0])


if __name__ == '__main__':
    unittest.main()
