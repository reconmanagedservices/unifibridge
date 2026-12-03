import { defineConfig } from 'vitest/config';
import { hevcJsGlue } from './build/hevcjs-glue-plugin';

export default defineConfig({
  plugins: [hevcJsGlue()],
  test: {
    globals: true,
    include: ['tests/unit/**/*.test.ts', 'tests/security/**/*.test.ts'],
    testTimeout: 60_000,
  },
});
