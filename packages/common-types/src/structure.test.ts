/**
 * Project Structure Enforcement Test
 *
 * Ensures every source file has a corresponding test file.
 * This prevents untested code from being merged.
 *
 * Exclusions:
 * - index.ts (barrel exports)
 * - *.d.ts (type definitions)
 * - types.ts, types/*.ts (type-only files)
 * - constants.ts, constants/*.ts (constant-only files)
 *
 * Cross-package scan ↔ turbo cache contract:
 *
 * This test scans every workspace src directory (see the `dirs` list in the
 * findSourceFiles call below). Because the test physically lives in @tzurot/common-types,
 * turbo.json overrides @tzurot/common-types#test to include sibling
 * services and packages src globs as cache inputs — without that, a new
 * file added under services/bot-client/src with no colocated test would
 * leave common-types' test cache valid (its OWN src didn't change),
 * turbo would replay the cached pass, and the missing test would slip
 * past local pnpm test only to fail in fresh-cache CI.
 *
 * If you broaden the dirs scanned below, broaden the matching inputs in
 * turbo.json (and vice versa). Keep them in lockstep.
 *
 * This file also enforces a naming convention for type definition files under
 * packages/common-types/src/types/: new files use kebab-case (lowercase
 * alphanumeric segments separated by single hyphens). A closed grandfather
 * list exempts a handful of pre-existing non-kebab-case files.
 *
 * - See GRANDFATHERED_TYPE_FILE_STEMS below for the exempted stems.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const PROJECT_ROOT = path.resolve(__dirname, '../../..');

// Files/patterns to exclude (don't require tests)
const EXCLUDE_PATTERNS = [
  /\.test\.ts$/,
  /\.spec\.ts$/,
  /\.d\.ts$/,
  /\/index\.ts$/,
  /\/types\.ts$/,
  /\/types\//,
  /\/constants\.ts$/,
  /\/constants\//,
  /\/generated\//,
  /\/_generated\//,
  /\/node_modules\//,
  /\/dist\//,
  // Config/setup files
  /vitest\.config\.ts$/,
  /setupTests\.ts$/,
  /testSetup\.ts$/,
  // Website (Astro) config-shape modules. content.config.ts declares the
  // content collections; brand.ts is a constants record whose only behavior
  // is a DELIBERATE silent fallback — an unset or unrecognized SITE_BRAND
  // builds the Tzurot brand rather than failing the build over a typoed env
  // var. Real logic added under services/website/src gets colocated tests
  // like everything else.
  /services\/website\/src\/brand\.ts$/,
  /services\/website\/src\/content\.config\.ts$/,
  // Thin static-file endpoint: a brand-conditional string. Its CONTENT is
  // asserted per brand by the docker-build-smoke website legs (robots
  // directives + substitution greps against the served container).
  /services\/website\/src\/pages\/robots\.txt\.ts$/,
  // Job handler WRAPPERS only (thin dispatch shells, tested via integration).
  // Deliberately does NOT cover jobs/handlers/pipeline/** — the pipeline steps
  // grew into substantive logic modules, and a blanket exclusion let an
  // extracted module ship without its colocated test (caught by review, not
  // by this gate). Direct children only.
  /\/jobs\/handlers\/[^/]+\.ts$/,
  // CLI scripts
  /\/scripts\//,
  // Legacy code
  /\/tzurot-legacy\//,
  // Type-only files (pure type definitions)
  /Types\.ts$/,
  // Test infrastructure (mocks, fixtures, setup, test utilities)
  /\/test\//,
  /\/mocks\//,
  /\/__mocks__\//, // vitest/jest auto-discovered manual mocks
  /\/fixtures\//,
  /test-utils\.ts$/,
  // Infrastructure singletons (Redis, Queue - tested via integration)
  /\/redis\.ts$/,
  /\/queue\.ts$/,
  // Pure interface files
  /^I[A-Z].*\.ts$/, // IMessageProcessor.ts, IReferenceStrategy.ts
  /\/I[A-Z][^/]*\.ts$/,
  // Utils that are helpers for other tested files
  /\/utils\/.*Helpers\.ts$/,
  /\/utils\/.*Config\.ts$/,
  /\/utils\/.*Formatter\.ts$/,
  // Factory files (test data creation helpers) — both the legacy in-package
  // `factories/` dirs and the extracted `@tzurot/test-factories` package, whose
  // per-resource builders are collectively tested by `factories.test.ts`.
  /\/factories\//,
  /\/test-factories\/src\//,
  // `@tzurot/test-utils` is pure test infrastructure: `seed.ts` (exercised by
  // `seed.component.test.ts`) and `setup-pglite.ts` — PGLite + real-Redis setup
  // that the colocated-unit-test rule doesn't apply to.
  /\/test-utils\/src\//,
  // Service singletons and caches (thin wrappers around Prisma/Redis/external APIs)
  /Service\.ts$/,
  /Cache\.ts$/,
  // Command utilities (Discord infrastructure)
  /\/commands\/.*\/utils\.ts$/,
  /deployCommands\.ts$/,
  /defineCommand\.ts$/,
  /subcommandContextRouter\.ts$/,
  /mixedModeSubcommandRouter\.ts$/,
  // Browse utilities (UI helpers)
  /\/browse\//,
  // API clients (thin wrappers around fetch, infrastructure-heavy)
  /apiClient\.ts$/,
  /Client\.ts$/,
  // Prisma singleton
  /\/prisma\.ts$/,
  // Context files (builder/container patterns)
  /Context\.ts$/,
  // Cross-turn detection (tested via ConversationalRAGService)
  /crossTurnDetection\.ts$/,
  // Sync validation (tested via integration)
  /syncValidation\.ts$/,
  // Langchain converter (tested via integration)
  /langchainConverter\.ts$/,
  // Channel fetcher utilities (thin wrappers tested via MessageContextBuilder)
  /\/channelFetcher\/ReactionProcessor\.ts$/,
  // Participant utils (tested via integration)
  /participantUtils\.ts$/,
  // Async handler (simple express wrapper)
  /asyncHandler\.ts$/,
  // Pure re-export barrel (no logic)
  /\/routes\/user\/persona\.ts$/,
  // Base classes (tested via concrete implementations)
  /Base[A-Z].*\.ts$/,
  // Job utils (tested via integration in conversationUtils.test.ts)
  /\/jobs\/utils\//,
  // Browse helpers (UI helpers tested via command tests)
  /browseHelpers\.ts$/,
  // Pure type/interface definitions (no logic to test)
  /DiagnosticTypes\.ts$/, // ai-worker diagnostic types
  /ContextBuildOptions\.ts$/, // bot-client context builder options interface
  /routeDeps\.ts$/, // api-gateway shared deps interface — pure type, no logic to test
  // bot-client composition root — pure DI wiring (no logic). Verified
  // indirectly by every integration test that exercises the services it
  // instantiates; any constructor-signature change is caught by TypeScript.
  /services\/bot-client\/src\/composition\.ts$/,
  // --- Tooling package exclusions ---
  // CLI command routers (thin wrappers that register yargs/cac commands, delegate to submodules)
  /packages\/tooling\/src\/commands\//,
  // Deployment scripts (operational, talk to Railway/external services)
  /packages\/tooling\/src\/deployment\//,
  // Cache inspection/clear (operational scripts, talk to filesystem)
  /packages\/tooling\/src\/cache\//,
  // BullMQ connection inspector (operational, requires live Redis)
  /packages\/tooling\/src\/inspect\//,
  // Xray formatters (thin presentation wrappers: JSON.stringify, chalk, markdown)
  /packages\/tooling\/src\/xray\/formatters\//,
  // Pure generated data (the confusables hand-table constants, no logic).
  // Its entire surface — every row and the merged total — is pinned by the
  // content-equality tie + per-row fixtures in attachmentProvenance.test.ts.
  /packages\/common-types\/src\/utils\/attachmentProvenanceConfusables\.ts$/,
];

function shouldExclude(filePath: string): boolean {
  return EXCLUDE_PATTERNS.some(pattern => pattern.test(filePath));
}

function findSourceFiles(dirs: string[]): string[] {
  const results: string[] = [];

  for (const dir of dirs) {
    const fullPath = path.join(PROJECT_ROOT, dir);
    if (!fs.existsSync(fullPath)) continue;

    try {
      // Use spawnSync with array args to prevent command injection
      const result = spawnSync('find', [fullPath, '-name', '*.ts', '-type', 'f'], {
        encoding: 'utf-8',
        maxBuffer: 10 * 1024 * 1024,
      });

      if (result.status !== 0 || result.stdout === null) {
        continue;
      }

      const files = result.stdout.trim().split('\n').filter(Boolean);
      for (const file of files) {
        const relativePath = path.relative(PROJECT_ROOT, file);
        if (!shouldExclude(relativePath)) {
          results.push(relativePath);
        }
      }
    } catch {
      // Directory might not exist or find might fail
    }
  }

  return results;
}

// Type-directory naming policy: this list is closed. An entry is removed
// only when its file is renamed to kebab-case; entries are never added.
// New files placed under packages/common-types/src/types/ use kebab-case
// from the start.
const GRANDFATHERED_TYPE_FILE_STEMS = new Set([
  'sttProvider',
  'configResolution',
  'conversationMessage',
  'personaResolution',
  'schemas/rawEnvelope',
]);

describe('Project Structure', () => {
  it('ensures every source file has a corresponding test file', () => {
    const dirs = [
      'services/ai-worker/src',
      'services/api-gateway/src',
      'services/bot-client/src',
      'services/website/src',
      'packages/clients/src',
      'packages/common-types/src',
      'packages/config-resolver/src',
      'packages/identity/src',
      'packages/conversation-history/src',
      'packages/cache-invalidation/src',
      'packages/embeddings/src',
      'packages/test-factories/src',
      'packages/test-utils/src',
      'packages/tooling/src',
    ];

    const sourceFiles = findSourceFiles(dirs);
    const missingTests: string[] = [];

    for (const file of sourceFiles) {
      const ext = path.extname(file);
      const dir = path.dirname(file);
      const name = path.basename(file, ext);

      // Expected test file: foo.ts -> foo.test.ts (co-located)
      const expectedTestFile = path.join(PROJECT_ROOT, dir, `${name}.test${ext}`);

      if (!fs.existsSync(expectedTestFile)) {
        missingTests.push(file);
      }
    }

    if (missingTests.length > 0) {
      const errorMessage = [
        `The following ${missingTests.length} source files are missing test files:`,
        '',
        ...missingTests.slice(0, 50).map(f => `  - ${f}`),
        missingTests.length > 50 ? `  ... and ${missingTests.length - 50} more` : '',
        '',
        'To fix: Create a corresponding .test.ts file for each source file.',
        'To exclude: Add the pattern to EXCLUDE_PATTERNS in structure.test.ts',
      ].join('\n');

      expect.fail(errorMessage);
    }
  });

  it('type definition files under packages/common-types/src/types use kebab-case', () => {
    const typesDir = path.join(PROJECT_ROOT, 'packages/common-types/src/types');
    const kebabCasePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
    const entries = fs.readdirSync(typesDir, { recursive: true }) as string[];

    const violations: string[] = [];
    const nonKebabStems = new Set<string>();

    for (const entry of entries) {
      if (!entry.endsWith('.ts')) continue;

      const fullPath = path.join(typesDir, entry);
      if (!fs.statSync(fullPath).isFile()) continue;

      const relativePath = path.relative(typesDir, fullPath);
      const dir = path.dirname(relativePath);
      const basename = path.basename(relativePath, '.ts');
      const stem = basename.replace(/\.(test|spec|d)$/, '');
      const stemPath = (dir === '.' ? stem : path.join(dir, stem)).split(path.sep).join('/');
      const reportPath = relativePath.split(path.sep).join('/');

      if (!kebabCasePattern.test(stem)) nonKebabStems.add(stemPath);
      if (kebabCasePattern.test(stem) || GRANDFATHERED_TYPE_FILE_STEMS.has(stemPath)) {
        continue;
      }

      violations.push(reportPath);
    }

    // The list is closed: an entry whose file was renamed or removed is stale and must go.
    const staleGrandfathers = [...GRANDFATHERED_TYPE_FILE_STEMS].filter(s => !nonKebabStems.has(s));
    expect(staleGrandfathers, 'grandfathered stems whose file was renamed or removed').toEqual([]);

    if (violations.length > 0) {
      const errorMessage = [
        `The following ${violations.length} type definition file(s) under packages/common-types/src/types are not kebab-case:`,
        '',
        ...violations.map(f => `  - types/${f}`),
        '',
        'To fix: rename to kebab-case (lowercase alphanumeric segments separated by single hyphens).',
        'See docs/reference/standards/FOLDER_STRUCTURE.md § Type Definitions.',
        'Renaming an existing file is not the fix for a grandfathered name — new files simply use kebab-case.',
      ].join('\n');

      expect.fail(errorMessage);
    }
  });
});
