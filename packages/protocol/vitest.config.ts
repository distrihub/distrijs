import { defineConfig } from 'vitest/config'

// `node`, never jsdom: the core must run where there is no DOM (React Native).
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
  },
})
