// The cf package provides runMain. Each invocation gets an isolated process.
// Sensitive arguments (notably Pages settings and KV values) travel over stdin.
import { runMain } from 'cf';
import { readFileSync } from 'node:fs';

try {
  await runMain(JSON.parse(readFileSync(0, 'utf8')));
} catch (error) {
  process.exitCode = error.code === 0 ? 0 : 1;
}
