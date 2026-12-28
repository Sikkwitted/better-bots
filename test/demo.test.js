import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './helpers.js';

// Goal: running the demo leaves nothing behind. It once started real virtual
// screens and never stopped them, which broke this suite until the next reboot.
test('the demo never starts a real desktop program, even where every one is installed', () => {
  const bin = tmpDir('fake-desktop-tools');
  const calls = path.join(bin, 'calls');
  for (const tool of ['Xvfb', 'x11vnc', 'xdotool', 'scrot', 'fluxbox', 'pcmanfm', 'xterm', 'dbus-run-session', 'bwrap', 'firefox', 'chromium']) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho ${tool} >> ${calls}\n`, { mode: 0o755 });
  }
  const demo = fileURLToPath(new URL('../demo/end-to-end.js', import.meta.url));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, BETTER_BOTS_DESKTOP: 'auto' };
  const result = spawnSync(process.execPath, [demo], { cwd: tmpDir('demo-cwd'), env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /What the host recorded/);
  const started = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter((c) => ['Xvfb', 'x11vnc'].includes(c)) : [];
  assert.deepEqual(started, []);
});
