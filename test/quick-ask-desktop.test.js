import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { makeGate, makeHost, say, tmpDir } from './helpers.js';
import { createServer } from '../src/server.js';

// Goal: the real box, on a real (hidden) screen: type, press Enter, it goes away, and one
// notification arrives when the bot is done. Pressing the shortcut again reuses it.

const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const missing = process.platform !== 'linux' ? 'the Linux box' : ['Xvfb', 'xvfb-run', 'dbus-run-session', 'xdotool', 'fluxbox'].find((c) => !has(c))
  ?? (spawnSync('/usr/bin/python3', ['-c', "import gi; gi.require_version('Gtk','3.0'); gi.require_version('WebKit2','4.1'); from gi.repository import Gtk, WebKit2"]).status === 0 ? null : 'GTK for Python');

const LISTENER = `
import sys, json
from gi.repository import Gio, GLib
xml = '<node><interface name="org.freedesktop.Notifications"><method name="Notify"><arg type="s" direction="in"/><arg type="u" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="as" direction="in"/><arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="out"/></method></interface></node>'
def called(c, s, p, i, m, a, inv):
    v = a.unpack(); open(sys.argv[1], 'a').write(json.dumps({'title': v[3], 'body': v[4], 'actions': v[5]}) + chr(10)); inv.return_value(GLib.Variant('(u)', (7,)))
def ready(c, n): c.register_object('/org/freedesktop/Notifications', Gio.DBusNodeInfo.new_for_xml(xml).interfaces[0], called, None, None)
Gio.bus_own_name(Gio.BusType.SESSION, 'org.freedesktop.Notifications', Gio.BusNameOwnerFlags.NONE, ready, None, None)
GLib.MainLoop().run()
`;

test('type, Enter, gone, notified: on a real screen', { skip: missing ? `needs ${missing}` : false, timeout: 60_000 }, async (t) => {
  const gate = makeGate();
  const { host } = makeHost({ script: (ctx) => (async function* () { if (ctx.payload.text === 'find a deal') await gate.promise; yield say('It’s **one** <b>that\'s $280</b>'); })() });
  host.registry.create({ id: 'agt_x', profile: { name: 'Xena' } });
  host.registry.create({ id: 'agt_r', profile: { name: 'Riley', desk: 'Deals', lead: true } });
  const token = 'a-token-that-is-long-enough-for-the-host';
  const server = createServer({ host, catalog: { list: async () => ({ models: [], providers: [] }), invalidate() {} }, live: true, token });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const dir = tmpDir('quick-ask'), at = (name) => path.join(dir, name);
  fs.writeFileSync(at('login'), `http://127.0.0.1:${server.address().port}/#token=${token}`);
  fs.writeFileSync(at('listener.py'), LISTENER); fs.writeFileSync(at('notes'), '');
  fs.writeFileSync(at('go.sh'), `
fluxbox >/dev/null 2>&1 &
/usr/bin/python3 "${at('listener.py')}" "${at('notes')}" &
sleep 1
ask() { /usr/bin/python3 -I "${path.resolve('deploy/linux/window.py')}" --ask "${dir}"; }
box() { xdotool search --name 'Better Bots: quick ask' 2>/dev/null | head -1; }
opened() { for i in $(seq 100); do W=$(box); [ -n "$W" ] && break; sleep .1; done; sleep .7; xdotool windowactivate --sync "$W"; }
closed() { for i in $(seq 60); do [ -z "$(box)" ] && echo closed >> "${at('log')}" && return; sleep .1; done; echo still-open >> "${at('log')}"; }
ask & opened
[ -n "$SHOT" ] && command -v import >/dev/null && import -window root "$SHOT"
xdotool type 'find a deal'; xdotool key Return; closed
ask; opened; echo "boxes $(pgrep -fc -- "--ask ${dir}")" >> "${at('log')}"
xdotool type 'second'; xdotool key Return; closed
ask; opened; xdotool type 'never sent'; xdotool key Escape; closed
touch "${at('released')}"; sleep 30
`);
  const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1280x800x24', 'dbus-run-session', '--', 'sh', at('go.sh')], { detached: true, stdio: 'ignore', env: { ...process.env, WAYLAND_DISPLAY: '', GDK_BACKEND: 'x11', HOME: dir, XDG_STATE_HOME: at('state'), XDG_CONFIG_HOME: at('config'), BETTER_BOTS_LOGIN_FILE: at('login'), NO_AT_BRIDGE: '1' } });
  t.after(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* it has already ended */ } });
  const until = async (what, ready) => { for (let i = 0; i < 300; i++) { if (ready()) return; await new Promise((r) => setTimeout(r, 100)); } assert.fail(`waited for ${what}: ${fs.existsSync(at('log')) ? fs.readFileSync(at('log'), 'utf8') : 'nothing happened'}`); };
  const asked = () => host.scheduler.durableRuns().map((r) => [r.agent_id, r.payload.text, r.payload.via]);
  const notes = () => fs.readFileSync(at('notes'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  await until('all three boxes', () => fs.existsSync(at('released')));
  assert.deepEqual(asked(), [['agt_r', 'find a deal', 'desktop'], ['agt_r', 'second', 'desktop']], 'the lead is first in line, and Escape sends nothing');
  assert.deepEqual(fs.readFileSync(at('log'), 'utf8').trim().split('\n'), ['closed', 'boxes 1', 'closed', 'closed'], 'it gets out of the way, and one process serves every press');
  assert.deepEqual(notes(), [], 'nothing is announced before it is true');
  gate.release();
  await until('both notifications', () => notes().length === 2);
  // Both ended together, so either may be announced first; each names its own request.
  assert.deepEqual(notes().sort((a, b) => a.body.localeCompare(b.body)), ['find a deal', 'second'].map((asked) => (
    { title: 'Riley finished', body: `${asked}\nIt’s one &lt;b&gt;that's $280&lt;/b&gt;`, actions: ['default', 'Open'] })));
  assert.equal(fs.readFileSync(at('state/better-bots/last-asked'), 'utf8'), 'agt_r');
});
