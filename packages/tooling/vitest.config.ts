import { defineConfig, mergeConfig } from 'vitest/config';
import baseConfig from '../../vitest.config.js';

const merged = mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      include: ['src/**/*.{test,spec}.ts'],
    },
  })
);

// src/test here is this package's test-audit code, not test helpers, so the root
// config's blanket exclude must not hide it from coverage.
merged.test.coverage.exclude = merged.test.coverage.exclude.filter(
  (pattern: string) => pattern !== '**/test/**'
);

// Thin wrapper paths: these mirror the "Tooling package exclusions" block in
// packages/common-types/src/structure.test.ts (see there for per-path reasons).
merged.test.coverage.exclude.push(
  'src/commands/**',
  'src/deployment/**',
  'src/cache/**',
  'src/inspect/**',
  'src/xray/formatters/**'
);

export default merged;
