import { defineConfig } from 'tsup';

export default defineConfig({
  // `conversation` is an entry of its own: an app that draws only conversations loads no chat store and no client.
  entry: { index: 'src/index.ts', 'conversation/index': 'src/conversation/index.ts' },
  format: ['cjs', 'esm'],
  dts: true,
  // Both entries read one theme: its context must be one module, not a copy in each.
  splitting: true,
  sourcemap: true,
  clean: true,
  external: ['react', 'react-native', 'react-native-svg', '@distri/core', '@distri/state', '@distri/state/react', '@distri/protocol'],
});
