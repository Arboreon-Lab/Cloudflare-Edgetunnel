import { build } from 'esbuild';
import { cp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const source = fileURLToPath(new URL('../runtime/', import.meta.url));
export async function prepareRuntime(directory) {
  await build({
    entryPoints: [path.join(source, 'worker.mjs')],
    outfile: path.join(directory, '_worker.js'),
    bundle: true,
    format: 'esm',
    target: 'es2022',
    external: ['cloudflare:sockets'],
  });
  await cp(path.join(source, 'public'), directory, { recursive: true });
}
