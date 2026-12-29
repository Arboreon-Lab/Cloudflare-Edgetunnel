import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import path from 'node:path';

export async function launch(app, port) {
  const server = createServer(app);
  const listen = async requested => {
    server.listen(requested, '127.0.0.1');
    await once(server, 'listening');
  };
  try {
    await listen(port);
  } catch (error) {
    if (error.code !== 'EADDRINUSE' || !port) throw error;
    await listen(0);
  }
  const actual = server.address().port;
  return { server, url: 'http://127.0.0.1:' + actual + '/', changed: port !== 0 && port !== actual };
}

export function openBrowser(url, platform = process.platform, start = spawn) {
  const [command, ...args] = platform === 'darwin'
    ? ['/usr/bin/open', url]
    : platform === 'win32'
      ? [path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler', url]
      : ['xdg-open', url];
  const fallback = () => console.warn('未能自动打开浏览器，请手动访问 ' + url);
  const child = start(command, args, { stdio: 'ignore', windowsHide: true });
  child.once('error', fallback);
  child.once('exit', code => { if (code) fallback(); });
  child.unref();
}
