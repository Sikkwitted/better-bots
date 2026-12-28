#!/usr/bin/python3 -I
"""The Better Bots app window: the console in its own window, already signed in.

The host keeps running as a service when the window closes, so bots keep working.

`--ask` opens the quick-ask box instead: one line to a bot from anywhere, and a
notification when it is done. `--set-shortcut` puts that on Ctrl+Alt+B.
"""
import ast
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.error
import urllib.request
from urllib.parse import urlsplit

APP_URL = 'http://127.0.0.1:4173'
# Written by the installer for the person who installed it; it holds the console token.
LOGIN_FILE = Path.home() / '.config/better-bots/console-url'
ICON = '/opt/better-bots/icon.png'
PROBLEM = ('<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><body style="font:16px system-ui;display:grid;place-content:center;'
           'text-align:center;gap:12px;height:90vh;margin:0 24px;color:#888"><div>{}</div><code>{}</code></body>')
STARTING = ('<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><body style="font:16px system-ui;display:grid;'
            'place-items:center;height:90vh;color:#888">Starting Better Bots…</body>')


def internal_url(uri):
    try:
        url = urlsplit(uri)
        return url.scheme == 'http' and url.hostname == '127.0.0.1' and url.port == 4173 and not url.username and not url.password
    except ValueError:
        return False


def external_url(uri):
    try:
        url = urlsplit(uri)
        return url.scheme in ('http', 'https') and bool(url.hostname) and not url.username and not url.password
    except ValueError:
        return False


def login_url(path=LOGIN_FILE):
    """The saved login link, or the plain console address if there is none."""
    try:
        saved = path.read_text().strip()
    except OSError:
        return APP_URL + '/'
    return saved if internal_url(saved) else APP_URL + '/'


def service(saved):
    """Where quick ask sends to, and the token for it. Only ever this computer:
    a server elsewhere is reached through a tunnel, which ends here too."""
    try:
        url = urlsplit(saved.strip())
        if url.scheme != 'http' or url.hostname != '127.0.0.1' or not url.port or url.username or url.password:
            return None
    except ValueError:
        return None
    token = urllib.parse.parse_qs(url.fragment).get('token', [''])[0]
    return (f'http://127.0.0.1:{url.port}', token) if token else None


class Client:
    def __init__(self, origin, token):
        self.origin, self.token = origin, token
        # A proxy set for the web must never be handed the console token.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def call(self, method, path, body=None):
        request = urllib.request.Request(self.origin + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                         headers={'Authorization': f'Bearer {self.token}', 'Content-Type': 'application/json'})
        try:
            with self.opener.open(request, timeout=10) as answer:
                return json.load(answer)
        except urllib.error.HTTPError as error:
            try:
                message = json.load(error).get('message')
            except ValueError:
                message = None
            raise Refused(message or f'Better Bots answered with an error ({error.code}).') from None


class Refused(Exception):
    """The app understood and said no; asking again will not change it."""


def follow(client, asked, announce, sleep=time.sleep, patience=1200):
    """Wait for one request to end and say so once. A request for an OK is said once
    too. The computer may sleep or the app restart meanwhile, so silence is not an end."""
    told = False
    quiet = 0
    while True:
        try:
            now = client.call('GET', '/api/quick?run_id=' + urllib.parse.quote(asked['run_id']))
            quiet = 0
        except Refused:
            return None
        except (OSError, ValueError):
            quiet += 1
            if quiet > patience:
                return None
            sleep(3)
            continue
        state = now['state']
        if state == 'needs_you' and not told:
            told = True
            announce(f"{now['name']} needs your OK", now['title'])
        elif state == 'working':
            told = False
        elif state in ('done', 'failed'):
            announce(f"{now['name']} finished" if state == 'done' else f"{now['name']} couldn’t finish", f"{now['title']}\n{now['text']}")
            return state
        elif state == 'stopped':
            return state
        sleep(3)


SHORTCUT = '<Primary><Alt>b'
ASK = '/usr/local/bin/better-bots-open --ask'


def gsettings(*args):
    return subprocess.run(['gsettings', *args], capture_output=True, text=True, check=True).stdout.strip()


def as_list(text):
    return ast.literal_eval(text.removeprefix('@as').strip())


def set_shortcut(desktop, run=gsettings):
    """Bind Ctrl+Alt+B where the desktop has a setting for it. Returns what to tell the
    person. Never takes keys that something else already uses."""
    desktop = desktop.lower()
    if 'gnome' in desktop or 'unity' in desktop:
        schema, key, base = 'org.gnome.settings-daemon.plugins.media-keys', 'custom-keybindings', '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/'
        entry, item, binding = base + 'better-bots/', schema + '.custom-keybinding', repr(SHORTCUT)
        path = lambda name: name
    elif 'cinnamon' in desktop:
        schema, key, base = 'org.cinnamon.desktop.keybindings', 'custom-list', '/org/cinnamon/desktop/keybindings/custom-keybindings/'
        entry, item, binding = 'better-bots', schema + '.custom-keybinding', repr([SHORTCUT])
        path = lambda name: f'{base}{name}/'
    else:
        return ('Your desktop keeps its shortcuts in its own settings. Add one that runs:\n'
                f'  {ASK}\nHyprland:  bind = CTRL ALT, B, exec, {ASK}\nSway:      bindsym Ctrl+Alt+b exec {ASK}\n'
                'KDE:       System Settings > Keyboard > Shortcuts > Add New > Command')
    current = as_list(run('get', schema, key))
    for name in current:
        if name != entry and SHORTCUT.lower() in run('get', f'{item}:{path(name)}', 'binding').lower().replace('<control>', '<primary>').replace('<ctrl>', '<primary>'):
            return f'Ctrl+Alt+B already runs something else, so nothing was changed. Add another shortcut that runs:\n  {ASK}'
    for field, value in (('name', repr('Better Bots: quick ask')), ('command', repr(ASK)), ('binding', binding)):
        run('set', f'{item}:{path(entry)}', field, value)
    if entry not in current:
        run('set', schema, key, repr([*current, entry]))
    return 'Done. Press Ctrl+Alt+B anywhere to ask a bot.'


def free_name(folder, suggested):
    """A path in `folder` that overwrites nothing: report.md, then report (2).md."""
    name = Path(suggested.replace('\\', '/')).name.strip().lstrip('.') or 'download'
    target, n = folder / name, 2
    while target.exists() or target.is_symlink():
        target, n = folder / f'{Path(name).stem} ({n}){Path(name).suffix}', n + 1
    return target


def notifier(Gio, GLib, on_click):
    """Desktop notifications, straight to whatever shows them. Never raises."""
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    shown = set()

    def acted(_bus, _sender, _path, _interface, _signal, parameters):
        if parameters.unpack()[0] in shown:
            shown.discard(parameters.unpack()[0])
            on_click()
    bus.signal_subscribe(None, 'org.freedesktop.Notifications', 'ActionInvoked', '/org/freedesktop/Notifications', None, Gio.DBusSignalFlags.NONE, acted)

    def notify(title, body):
        # Some desktops read the body as markup; a bot wrote part of it.
        # Only these three matter there, and some show an escaped apostrophe as it is.
        safe = body.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
        try:
            shown.add(bus.call_sync('org.freedesktop.Notifications', '/org/freedesktop/Notifications', 'org.freedesktop.Notifications', 'Notify',
                GLib.Variant('(susssasa{sv}i)', ('Better Bots', 0, ICON, title, safe, ['default', 'Open'], {'desktop-entry': GLib.Variant('s', 'better-bots')}, -1)),
                GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 5000, None).unpack()[0])
        except GLib.Error as error:
            print(f'better-bots: no notification could be shown: {error.message}', file=sys.stderr)
    return notify


def systemctl(*args):
    done = subprocess.run(['systemctl', *args], capture_output=True, text=True, timeout=150)
    return done.returncode, done.stdout


def start_if_stopped(run=systemctl):
    """Start Better Bots if it is installed here and not running; the desktop asks for
    the password. Returns what to tell the person when that did not work, else None."""
    by_hand = 'Better Bots isn’t running. To start it, run this in a terminal:', 'sudo systemctl start better-bots'
    try:
        _code, out = run('show', 'better-bots.service', '--property=LoadState,ActiveState')
        state = dict(line.split('=', 1) for line in out.split() if '=' in line)
        if state.get('LoadState') != 'loaded':
            return 'Better Bots isn’t answering. If it runs on another computer, connect to that first.', ''
        if state.get('ActiveState') not in ('inactive', 'failed'):
            return None  # Running or on its way up.
        return None if run('start', 'better-bots.service')[0] == 0 else by_hand
    except (OSError, subprocess.SubprocessError):
        return by_hand


def host_answers():
    try:
        with urllib.request.urlopen(APP_URL + '/healthz', timeout=2):
            return True
    except urllib.error.HTTPError:
        return True  # 503 means running but degraded; the console explains why.
    except OSError:
        return False


def ask(Gtk, Gio, GLib):
    """The quick-ask box. One process serves every press of the shortcut and stays only
    as long as something it was asked for is unfinished or its notification can be clicked."""
    login = Path(os.environ.get('BETTER_BOTS_LOGIN_FILE') or LOGIN_FILE)
    memory = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'better-bots/last-asked'

    class Ask(Gtk.Application):
        def __init__(self):
            super().__init__(application_id='org.betterbots.QuickAsk', flags=Gio.ApplicationFlags.FLAGS_NONE)
            self.box = None
            self.connect('activate', self.show_box)
            self.connect('startup', lambda _app: setattr(self, 'notify_person', notifier(Gio, GLib, self.open_app)))

        def open_app(self):
            subprocess.Popen([sys.executable, '-I', os.path.abspath(__file__)], start_new_session=True)

        def show_box(self, _app):
            if self.box:
                self.box.present()
                return
            box = self.box = Gtk.ApplicationWindow(application=self, title='Better Bots: quick ask')
            # A small fixed dialog floats in the middle, on tiling desktops too.
            from gi.repository import Gdk
            box.set_type_hint(Gdk.WindowTypeHint.DIALOG)
            box.set_position(Gtk.WindowPosition.CENTER)
            box.set_decorated(False)
            box.set_resizable(False)
            box.set_keep_above(True)
            box.connect('destroy', lambda _w: setattr(self, 'box', None))
            box.connect('key-press-event', lambda _w, event: event.keyval == Gdk.KEY_Escape and (box.destroy(), True)[1])
            style = Gtk.CssProvider()
            style.load_from_data(b'window.ask{background:#161618;border:1px solid #3a3a3f}'
                b'.ask entry{font-size:19px;padding:12px 14px;min-width:560px;border-radius:9px;background:#242426;color:#f0f0f0;border:1px solid #55555c;box-shadow:none}'
                b'.ask entry:focus{border-color:#a78bfa}.ask label{color:#d6d6d9;font-size:14px}.ask label.title{color:#f0f0f0;font-size:16px;font-weight:600}'
                b'.ask combobox button{background:#242426;color:#f0f0f0;border:1px solid #55555c;border-radius:8px;box-shadow:none;text-shadow:none;padding:4px 10px}.ask combobox button:focus{border-color:#a78bfa}.ask combobox arrow{color:#d6d6d9}')
            Gtk.StyleContext.add_provider_for_screen(box.get_screen(), style, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
            box.get_style_context().add_class('ask')
            column = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=18)
            title = Gtk.Label(label='What do you want done?', xalign=0)
            title.get_style_context().add_class('title')
            column.pack_start(title, False, False, 0)
            self.entry = Gtk.Entry()
            self.entry.get_accessible().set_name('What do you want done?')
            self.entry.connect('activate', self.send)
            row = Gtk.Box(spacing=10)
            self.who = Gtk.ComboBoxText()
            self.who.get_accessible().set_name('Which bot')
            self.note = Gtk.Label(label='Enter to send, Esc to close', xalign=1, wrap=True, max_width_chars=48)
            row.pack_start(self.who, False, False, 0)
            row.pack_end(self.note, True, True, 0)
            column.pack_start(self.entry, False, False, 0)
            column.pack_start(row, False, False, 0)
            box.add(column)
            box.show_all()
            self.entry.grab_focus()
            box.present()
            self.background(self.load, self.loaded)

        def background(self, work, then):
            """Never freeze the box on the network. `then` gets (result, error)."""
            def go():
                try:
                    result = (work(), None)
                except Refused as error:
                    result = (None, str(error))
                except (OSError, ValueError):
                    result = (None, 'Better Bots isn’t answering. Is it running?')
                GLib.idle_add(lambda: then(*result) and False)
            threading.Thread(target=go, daemon=True).start()

        def load(self):
            try:
                found = service(login.read_text())
            except OSError:
                found = None
            if not found:
                raise Refused('Open Better Bots once first, so this box can sign in.')
            self.client = Client(*found)
            return self.client.call('GET', '/api/quick')['bots']

        def loaded(self, bots, error):
            if not self.box:
                return
            if error or not bots:
                self.note.set_text(error or 'You have no bots yet. Make a team in Better Bots first.')
                return
            try:
                last = memory.read_text().strip()
            except OSError:
                last = ''
            for bot in bots:
                self.who.append(bot['id'], bot['name'] + (f" · {bot['desk']}" if bot['desk'] else ''))
            if not (last and self.who.set_active_id(last)):
                self.who.set_active(0)

        def send(self, _entry):
            text, who = self.entry.get_text().strip(), self.who.get_active_id()
            if not text or not who or not self.entry.get_sensitive():
                return
            self.entry.set_sensitive(False)
            self.note.set_text('Sending…')
            self.background(lambda: self.client.call('POST', '/api/quick', {'agent_id': who, 'text': text, 'via': 'desktop'}), self.sent)

        def sent(self, asked, error):
            if error:
                # Keep what was typed; the person may want to send it again.
                if self.box:
                    self.entry.set_sensitive(True)
                    self.entry.grab_focus()
                    self.note.set_text(error)
                return
            try:
                memory.parent.mkdir(parents=True, exist_ok=True)
                memory.write_text(asked['agent_id'])
            except OSError:
                pass
            self.hold()
            threading.Thread(target=self.wait_for, args=(self.client, asked), daemon=True).start()
            if self.box:
                box = self.box
                self.note.set_text(f"{asked['name']} is on it. You’ll get a notification.")
                GLib.timeout_add(1300, lambda: box.destroy() and False)

        def wait_for(self, client, asked):
            ended = follow(client, asked, lambda title, body: GLib.idle_add(lambda: self.notify_person(title, body) and False))
            # Stay a while so that clicking the notification still opens the app.
            GLib.timeout_add_seconds(900 if ended in ('done', 'failed') else 0, lambda: self.release() and False)
    return Ask()


def main(argv):
    if '--set-shortcut' in argv:
        print(set_shortcut(os.environ.get('XDG_CURRENT_DESKTOP', '')))
        return 0

    import gi
    gi.require_version('Gtk', '3.0')
    gi.require_version('WebKit2', '4.1')
    from gi.repository import Gtk, Gio, GLib, WebKit2

    GLib.set_prgname('better-bots')
    GLib.set_application_name('Better Bots')

    if '--ask' in argv:
        return ask(Gtk, Gio, GLib).run(None)

    class Window(Gtk.Application):
        def __init__(self):
            super().__init__(application_id='org.betterbots.BetterBots', flags=Gio.ApplicationFlags.FLAGS_NONE)
            self.connect('activate', self.activate_window)

        def activate_window(self, _app):
            if self.get_active_window():
                self.get_active_window().present()
                return
            window = Gtk.ApplicationWindow(application=self, title='Better Bots')
            window.set_default_size(1240, 820)
            if Path(ICON).is_file():
                window.set_icon_from_file(ICON)
            self.web = WebKit2.WebView()
            self.web.get_settings().set_enable_developer_extras(False)
            self.web.connect('decide-policy', self.navigation)
            # Only this app's own pages load here, and they may notify. Nothing else is granted.
            self.web.connect('permission-request', lambda _view, request: (
                request.allow() if isinstance(request, WebKit2.NotificationPermissionRequest) else request.deny(), True)[1])
            self.notify_person = notifier(Gio, GLib, lambda: self.activate())
            self.web.get_context().connect('download-started', self.downloading)
            # The console decides when to speak; the window is what can be heard. Its own
            # address is allowed from the start, so nobody meets a permission question.
            self.web.get_context().connect('initialize-notification-permissions', lambda context: context.initialize_notification_permissions(
                [WebKit2.SecurityOrigin.new_for_uri(APP_URL)], []))
            self.web.connect('show-notification', lambda _view, note: (self.notify_person(note.get_title() or 'Better Bots', note.get_body() or ''), True)[1])
            self.web.connect('load-failed', self.load_failed)
            window.add(self.web)
            window.show_all()
            self.web.load_html(STARTING, None)
            if not host_answers():
                threading.Thread(target=self.start_host, daemon=True).start()
            self.wait_for_host()

        def start_host(self):
            problem = start_if_stopped()
            if problem:
                GLib.idle_add(lambda: not host_answers() and self.web.load_html(PROBLEM.format(*problem), None) and False)

        def wait_for_host(self):
            # The service may still be starting right after login or install.
            if host_answers():
                self.web.load_uri(login_url())
                return False
            GLib.timeout_add_seconds(2, self.wait_for_host)
            return False

        def load_failed(self, _view, _event, uri, _error):
            if internal_url(uri):
                self.web.load_html(STARTING, None)
                GLib.timeout_add_seconds(2, self.wait_for_host)
                return True
            return False

        def downloading(self, _context, download):
            # The window has no download bar, so a saved file is announced.
            failed = []

            def choose(chosen, suggested):
                folder = Path(GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) or Path.home())
                folder.mkdir(parents=True, exist_ok=True)
                chosen.set_destination(free_name(folder, suggested).as_uri())
                return True
            download.connect('decide-destination', choose)
            download.connect('failed', lambda _d, error: (failed.append(1), self.notify_person('Download didn’t finish', error.message)))

            def saved(done):
                where = done.get_destination() or ''
                if not failed and where:
                    file = Path(urllib.parse.unquote(urlsplit(where).path) if where.startswith('file:') else where)
                    self.notify_person(f'Saved {file.name}', f'It’s in {file.parent.name or file.parent}.')
            download.connect('finished', saved)

        def navigation(self, _view, decision, kind):
            if kind not in (WebKit2.PolicyDecisionType.NAVIGATION_ACTION, WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION):
                return False
            action = decision.get_navigation_action()
            uri = action.get_request().get_uri()
            if uri.startswith('about:') or (internal_url(uri) and kind == WebKit2.PolicyDecisionType.NAVIGATION_ACTION):
                return False
            # Sign-in pages and other sites open in the person's own browser. The
            # console opens a sign-in page only after the server answers, which
            # WebKit no longer counts as the click that asked for it, so a
            # window.open from the console goes through; a page load still needs a click.
            decision.ignore()
            asked = action.is_user_gesture() or kind == WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION
            if asked and external_url(uri):
                Gio.AppInfo.launch_default_for_uri(uri, None)
            return True

    return Window().run(argv)


if __name__ == '__main__':
    raise SystemExit(main(sys.argv))
