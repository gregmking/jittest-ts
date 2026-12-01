import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    // Run tests (and collect coverage) directly against workspace sources instead of built `dist/`.
    alias: [
      {
        find: /^@jittest-ts\/([a-z-]+)$/,
        replacement: path.join(rootDir, 'packages/$1/src/index.ts'),
      },
    ],
  },
  test: {
    environment: 'node',
    pool: 'forks',
    isolate: true,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: ['packages/*/src/**/*.test.ts', 'packages/cli/src/bin.ts'],
      reporter: ['text-summary', 'html'],
      // Unit-test floor (integration suites exercise the sandbox/CLI paths separately).
      thresholds: { statements: 65, branches: 75, functions: 72, lines: 65 },
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['packages/*/src/**/*.test.ts'],
          exclude: ['**/*.integration.test.ts', '**/node_modules/**'],
          testTimeout: 30_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['packages/*/src/**/*.integration.test.ts'],
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
