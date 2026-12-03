import { defineConfig } from 'vitest/config';
import { hevcJsGlue } from './build/hevcjs-glue-plugin';

// `npm run bench`: throughput measurements, not part of the test suite.
export default defineConfig({
  plugins: [hevcJsGlue()],
  test: { include: ['scripts/bench/*.bench.ts'], testTimeout: 600_000, silent: false },
});
