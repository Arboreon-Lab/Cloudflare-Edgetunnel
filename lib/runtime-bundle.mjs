import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const source = fileURLToPath(new URL('../runtime/', import.meta.url));
export async function prepareRuntime(directory) {
  await build({
    entryPoints: [path.join(source, 'worker.mjs')],
    outfile: path.join(directory, '_worker.js'),
    bundle: true,
    minify: true,
    charset: 'utf8',
    format: 'esm',
    target: 'es2022',
    external: ['cloudflare:sockets'],
  });
}
