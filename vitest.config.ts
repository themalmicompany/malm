import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['tests/support/server-sign-in.setup.ts'],
    include: [
      'eslint.config.test.ts',
      'tests/**/*.test.ts',
      'apps/**/*.test.ts',
      'packages/**/*.test.ts',
      'infra/**/*.test.ts',
      'apps/**/*.browser.ts',
    ],
    testTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['apps/*/src/**/*.ts', 'packages/*/src/**/*.ts'],
      // Test files are already excluded through test.include; this drops test support kept in src.
      exclude: ['**/tests/**', '**/fixtures/**', '**/*.fixture.ts', '**/*.fixture.schema.ts'],
      reporter: ['text', 'json-summary', 'lcov'],
    },
  },
});
