import { defineConfig } from 'vite';

// React Native in the browser: the pieces import `react-native`, which is react-native-web here, as an Expo app has it.
const extensions = ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.mjs', '.json'];

export default defineConfig({
  base: './',
  resolve: { alias: [{ find: /^react-native$/, replacement: 'react-native-web' }], extensions, dedupe: ['react', 'react-dom'] },
  esbuild: { jsx: 'automatic' },
  define: { global: 'globalThis', __DEV__: 'false', 'process.env.NODE_ENV': '"production"' },
  optimizeDeps: { esbuildOptions: { resolveExtensions: extensions, loader: { '.js': 'jsx' } } },
});
