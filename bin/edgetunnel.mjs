#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { launch, openBrowser } from '../lib/launcher.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const usage = `Edgetunnel ${pkg.version}
  npx --yes ${pkg.name}@latest [--port 3000] [--no-open]

  --port <0-65535>   选择本地端口，0 表示自动分配
  --no-open          只打印本机地址
  -v, --version      显示版本
  -h, --help         显示帮助`;

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    port: { type: 'string' }, 'no-open': { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  if (values.version) return console.log(pkg.version);
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (!(minor >= ({ 22: 23, 24: 22, 26: 12 })[major])) {
    throw Error('请使用兼容 cf 1.0.0 的 Node.js 版本（' + pkg.engines.node + '）。');
  }
  const port = values.port ?? process.env.PORT ?? '3000';
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw Error('端口应为 0 到 65535 之间的整数。');

  const { app } = await import('../server.mjs');
  const { stopCf } = await import('../lib/cf-oauth.mjs');
  const { server, url, changed } = await launch(app, Number(port));
  const stop = () => {
    server.close();
    server.closeAllConnections();
    stopCf();
    process.exit(0);
  };
  for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(event, stop);
  if (changed) console.log('端口 ' + port + ' 已占用，已自动切换。');
  console.log('Edgetunnel ' + pkg.version + '  ' + url + '\n按 Ctrl+C 退出。');
  if (!values['no-open'] && process.env.BROWSER !== 'none') openBrowser(url);
}

main().catch(error => {
  console.error('Edgetunnel 启动失败。' + error.message);
  process.exitCode = 1;
});
