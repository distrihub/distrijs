import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { defineConfig } from 'tsup';

export default defineConfig({
  // `conversation` is an entry of its own: an app that draws only conversations loads no chat store and no client.
  entry: { index: 'src/index.ts', 'conversation/index': 'src/conversation/index.ts' },
  format: ['cjs', 'esm'],
  dts: true,
  // Both entries read one theme: its context must be one module, not a copy in each.
  splitting: true,
  sourcemap: true,
  // Splitting CJS adds the generated chunk's absolute filename to its map.
  // Keep the mapping but leave the build directory out of the published pack.
  async onSuccess() {
    for (const file of readdirSync('dist', { recursive: true })) {
      if (!file.endsWith('.cjs.map')) continue;
      const path = join('dist', file);
      const map = JSON.parse(readFileSync(path, 'utf8'));
      const local = (name: string) => isAbsolute(name) ? relative(dirname(path), name).split(sep).join('/') : name;
      if (map.file) map.file = local(map.file);
      map.sources = map.sources.map(local);
      writeFileSync(path, JSON.stringify(map));
    }
  },
  clean: true,
  external: ['react', 'react-native', 'react-native-svg', '@distri/core', '@distri/state', '@distri/state/react', '@distri/protocol'],
});
