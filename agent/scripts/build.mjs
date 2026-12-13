import { build } from 'esbuild';
import { chmod } from 'node:fs/promises';
for (const [name, entry] of [
  ['cli', 'cli'],
  ['server', 'http-server'],
]) {
  const outfile = 'dist/' + name + '.mjs';
  const shim = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";
  await build({
    entryPoints: ['src/' + entry + '.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    banner: { js: (name === 'cli' ? '#!/usr/bin/env node\n' : '') + shim },
  });
  if (name === 'cli') await chmod(outfile, 0o755);
}
