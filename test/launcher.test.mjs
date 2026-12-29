import { strict as assert } from 'node:assert';
import { once, EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { launch, openBrowser } from '../lib/launcher.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const cli = fileURLToPath(new URL('../' + pkg.bin.edgetunnel, import.meta.url));

test('help and version work outside the repository without opening a server', () => {
  const run = arg => execFileSync(process.execPath, [cli, arg], { cwd: tmpdir(), encoding: 'utf8', stdio: 'pipe' });
  assert.equal(run('--version').trim(), pkg.version);
  assert.match(run('--help'), /npx --yes @arboreon-lab\/edgetunnel@latest/);
  assert.throws(() => run('--port=65536'), error => error.status === 1);
  assert.throws(() => run('--port=3000;echo'), error => error.status === 1);
  assert.throws(() => run('--host=0.0.0.0'), error => error.status === 1);
});

test('an occupied port remains untouched and only a new loopback address is offered', async t => {
  const old = createServer((_, res) => res.end('original'));
  old.listen(0, '127.0.0.1');
  await once(old, 'listening');
  t.after(() => old.close());
  const port = old.address().port;
  const { server, url, changed } = await launch((_, res) => res.end('wizard'), port);
  t.after(() => server.close());
  assert(changed);
  assert.equal(server.address().address, '127.0.0.1');
  assert.notEqual(server.address().port, port);
  assert.equal(await (await fetch(url)).text(), 'wizard');
  assert.equal(await (await fetch('http://127.0.0.1:' + port)).text(), 'original');
});

test('browser launch hands the selected URL to the OS without a shell', () => {
  const url = 'http://127.0.0.1:12345/';
  for (const os of ['darwin', 'linux', 'win32']) {
    let calls = 0;
    openBrowser(url, os, (command, args, options) => {
      calls++;
      assert.equal(args.at(-1), url);
      assert(!options.shell);
      if (os === 'win32') assert(command.endsWith('rundll32.exe'));
      else assert.equal(command, os === 'darwin' ? '/usr/bin/open' : 'xdg-open');
      return Object.assign(new EventEmitter(), { unref() {} });
    });
    assert.equal(calls, 1);
  }
});
