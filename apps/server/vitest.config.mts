import swc from 'unplugin-swc';
import { defineProject } from 'vitest/config';

// esbuild (Vitest's default transformer) drops `emitDecoratorMetadata`, which
// NestJS DI depends on. SWC honours the tsconfig flags, so it is used instead.
export default defineProject({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    name: 'server',
    environment: 'node',
    globals: false,
    setupFiles: ['./test/support/unit-env.ts'],
    include: ['src/**/*.test.ts', 'test/architecture-*.test.ts'],
    // #302: overridable so scripts/bounded.sh can cap worker pools under concurrent agent load.
    maxWorkers: process.env.VITEST_MAX_WORKERS ? Number(process.env.VITEST_MAX_WORKERS) : '50%',
  },
});
