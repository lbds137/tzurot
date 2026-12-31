/**
 * Guards packages/tooling/turbo.json against drifting out of sync with the
 * trees the tooling tests read from OUTSIDE this package.
 *
 * Several tooling tests (and the source modules they call with a real default
 * root) read files outside this package at runtime; the package-level
 * turbo.json must declare every such tree as a cache input, or an edit in a
 * swept tree passes a local full test run via stale cache hit while CI (always
 * cold) fails. Two mechanisms keep that contract from depending on memory:
 *
 * 1. Imported scan-root constants. Each guard's actual scan-root constant is
 *    imported, so changing a scan root without updating turbo.json fails here.
 * 2. A manifest backed by a mechanical scan. Every `*.ts` file under
 *    `packages/tooling/src` is scanned for signals that it reaches outside
 *    the package (a relative climb past the package root, a repo-root
 *    identifier, a `git rev-parse --show-toplevel` call). Each signalling file
 *    must be classified in REPO_ESCAPE_MANIFEST as either `reads` (the
 *    repo-relative roots it reads, which feed REQUIRED_ROOTS) or `exempt` with
 *    a reason. A new file that reads a new outside tree therefore fails here
 *    until it is classified AND its tree is declared in turbo.json.
 *
 * Both turbo tasks are asserted, which also pins the two glob lists against
 * drifting apart (JSON allows neither comments nor anchors, so the duplication
 * itself is unavoidable).
 *
 * turbo.json also uses `$TURBO_DEFAULT$` for the package's OWN files — broader
 * than the root test task's `src/**`-style list, deliberately: it picks up
 * test-fixtures/ and config files without hand-maintaining a second glob list,
 * and over-invalidation is the safe direction for a guard package.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HOOKS_DIR, HUSKY_DIR } from './dev/check-hook-probes-registry.js';
import { MONITOR_COMMAND_SURFACES } from './dev/check-monitor-command.js';
import { SCAN_ROOTS } from './dev/check-prompt-tags.js';
import { QUEUE_REL_PATH } from './dev/backlogHalfFinished.js';
import { LEDGER_PATH } from './dev/cadence.js';
import { SCOPE_DOC_SURFACES } from './dev/check-commit-scope-sync.js';
import { SEARCH_ROOTS } from './audits/check-proposal-orphans.js';
import { SCAN_DIRS } from './audits/check-claude-content-refs.js';
import { RAW_CONTENT_ALLOWLIST } from './eslint/raw-content-allowlist.js';
import { BUILDER_IMPORT_ALLOWLIST } from './eslint/builder-import-allowlist.js';
import { ENTITY_GLYPH_ALLOWLIST } from './eslint/entity-glyph-allowlist.js';
import { CUSTOM_ID_SPLIT_ALLOWLIST } from './eslint/custom-id-split-allowlist.js';
import { DISCORD_TIMESTAMP_ALLOWLIST } from './eslint/discord-timestamp-allowlist.js';
import { INLINE_BULLET_ALLOWLIST } from './eslint/inline-bullet-allowlist.js';
import { CUSTOM_ID_FAMILY_FACTORY_PATH } from './eslint/no-raw-custom-id-split.js';
import { COMMANDS_REL_DIR, OUTPUT_REL_PATH } from './codegen/command-types.js';

const srcRoot = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(srcRoot, '..');
const repoRoot = path.resolve(packageRoot, '..', '..');
/** Repo-relative location of the scanned source tree. */
const SRC_REL = 'packages/tooling/src';

/**
 * Workspace inventories behind the enumerated roots below. A directory listing
 * cannot be expressed as one turbo glob (`coversRoot` rejects wildcard tails
 * that carry a filter), so each member is listed and the inventory test pins
 * these lists against the directories on disk.
 */
const OTHER_PACKAGES = [
  'cache-invalidation',
  'clients',
  'common-types',
  'config-resolver',
  'conversation-history',
  'embeddings',
  'identity',
  'test-factories',
  'test-utils',
] as const;
const SERVICES = ['ai-worker', 'api-gateway', 'bot-client', 'voice-engine', 'website'] as const;
/** Services that ship a `src/` tree and a `package.json` (voice-engine is Python). */
const NODE_SERVICES = ['ai-worker', 'api-gateway', 'bot-client', 'website'] as const;
const STRYKER_PACKAGES = [
  'cache-invalidation',
  'clients',
  'config-resolver',
  'conversation-history',
  'identity',
] as const;

/** Every workspace `src/` tree except this package's own. */
const SOURCE_TREES: readonly string[] = [
  ...OTHER_PACKAGES.map(p => `packages/${p}/src`),
  ...NODE_SERVICES.map(s => `services/${s}/src`),
];
/** Every workspace `package.json` except this package's own. */
const WORKSPACE_MANIFESTS: readonly string[] = [
  ...OTHER_PACKAGES.map(p => `packages/${p}/package.json`),
  ...NODE_SERVICES.map(s => `services/${s}/package.json`),
];
const SERVICE_DOCKERFILES: readonly string[] = SERVICES.map(s => `services/${s}/Dockerfile`);
const STRYKER_CONFIGS: readonly string[] = STRYKER_PACKAGES.map(
  p => `packages/${p}/stryker.config.mjs`
);

/** Roots the website-image watch-pattern check reads or stats at test time. */
const WATCH_PATTERN_READS: readonly string[] = [
  'services/website/Dockerfile',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.dockerignore',
  'docs/legal',
  'docs/guides',
  'docs/commands.md',
];

/** Closed vocabulary for `exempt` reasons. */
const EXEMPT = {
  fsMock: 'mocks node:fs wholesale',
  tmpOnly: 'computes the root but only writes into a tmpdir',
  gitOnly: 'root is only passed to mocked git/execFile',
  fixtureStrings: 'paths are fixture strings, never read',
  source: 'runtime source; its tests inject a tmp root',
  scanner: 'the scanner; its patterns are fixtures',
  packageLocal: 'root-relative paths only reach trees inside packages/tooling',
  probeCwd: 'root is only the cwd of dummy probe scripts',
} as const;

type ManifestEntry = { reads: readonly string[]; why?: string } | { exempt: string };

/**
 * Classification of every tooling file the scan reports as reaching outside
 * the package. Keys are paths relative to `packages/tooling/src`. `reads`
 * lists the repo-relative roots the file touches at test time, directly or via
 * the source module it calls with a real default root. A root that a test only
 * stats (existence) is still listed: creating or deleting it changes the
 * outcome.
 */
const REPO_ESCAPE_MANIFEST: Record<string, ManifestEntry> = {
  'audits/advisories-overrides.test.ts': { reads: ['package.json'] },
  'audits/audit-tool-registry.test.ts': { exempt: EXEMPT.fixtureStrings },
  'audits/canary.test.ts': { exempt: EXEMPT.packageLocal },
  'audits/check-audit-tool-docs.test.ts': { exempt: EXEMPT.packageLocal },
  'audits/check-audit-tool-docs.ts': { exempt: EXEMPT.source },
  'audits/check-claude-content-refs.test.ts': { reads: [...SCAN_DIRS] },
  'audits/check-claude-content-refs.ts': { exempt: EXEMPT.source },
  'audits/check-proposal-orphans.test.ts': { reads: [...SEARCH_ROOTS, 'docs/proposals/backlog'] },
  'audits/check-proposal-orphans.ts': { exempt: EXEMPT.source },
  'audits/docs-orphan-scan.test.ts': { exempt: EXEMPT.tmpOnly },
  'audits/docs-orphan-scan.ts': { exempt: EXEMPT.source },
  'audits/health.test.ts': { reads: ['.github/workflows/weekly-audit.yml'] },
  'characters/classify.test.ts': {
    reads: ['services/api-gateway/src/routes/user/personality/update.ts'],
  },
  'codegen/command-types.test.ts': { reads: [COMMANDS_REL_DIR, OUTPUT_REL_PATH] },
  'codegen/command-types.ts': {
    reads: [COMMANDS_REL_DIR, OUTPUT_REL_PATH],
    why: 'resolves the repo root itself when no rootDir is passed',
  },
  'codegen/handler-paths.test.ts': {
    reads: ['services/api-gateway/src/routes'],
    why: 'existsSync and export-name scan of every mapped route handler',
  },
  'codegen/routes.ts': { exempt: EXEMPT.source },
  'cpd/reportFreshness.ts': { exempt: EXEMPT.source },
  'db/check-migration-safety.test.ts': { exempt: EXEMPT.fsMock },
  'db/driftIgnoreSchema.test.ts': {
    reads: ['prisma/drift-ignore.json', 'prisma/drift-ignore.schema.json'],
  },
  'db/protectedIndexRegistries.test.ts': { reads: ['prisma/drift-ignore.json'] },
  'db/protectedIndexRegistry.test.ts': { exempt: EXEMPT.fsMock },
  'db/protectedIndexRegistry.ts': {
    reads: ['prisma/drift-ignore.json'],
    why: 'loaded at module import, so every importer (check-migration-safety, inspect-database) reads it',
  },
  'deployment/dockerfile-sources.test.ts': {
    reads: ['services/website/Dockerfile'],
    why: 'reads the real website Dockerfile',
  },
  'deployment/watch-patterns.test.ts': {
    reads: WATCH_PATTERN_READS,
    why: 'reads the real website Dockerfile; the other roots are COPY sources and ignore files the check stats',
  },
  'deployment/watch-patterns.ts': {
    reads: WATCH_PATTERN_READS,
    why: 'DEFAULT_REPO_ROOT is hard-wired; the test calls it with the default',
  },
  'dev/backlogHalfFinished.test.ts': { reads: [QUEUE_REL_PATH] },
  'dev/boardPaths.test.ts': { reads: ['backlog.config.yml'] },
  'dev/cadence.test.ts': { reads: [LEDGER_PATH] },
  'dev/check-boundaries.test.ts': {
    reads: ['packages/common-types/src'],
    why: 'the drift guard walks the real tree via importActual while node:fs is mocked for the scanner tests',
  },
  'dev/check-commit-scope-sync.test.ts': {
    reads: ['commitlint.config.cjs', ...SCOPE_DOC_SURFACES],
    why: 'also lists the packages/ and services/ directories; the inventory test pins those names',
  },
  'dev/check-deferred-refs.test.ts': {
    reads: ['.husky/pre-commit', '.husky/pre-push'],
    why: 'node:fs is mocked; the real hook files are read through importActual',
  },
  'dev/check-gate-parity.test.ts': { reads: ['.github/workflows/ci.yml', 'package.json'] },
  'dev/check-hook-probes-registry.test.ts': { reads: [HOOKS_DIR, HUSKY_DIR] },
  'dev/check-hook-probes.test.ts': { exempt: EXEMPT.probeCwd },
  'dev/check-hook-wiring.test.ts': {
    reads: ['.claude/settings.json', HOOKS_DIR, HUSKY_DIR],
    why: 'the wiring corpus is settings.json plus husky scripts plus every hook',
  },
  'dev/check-memory-content-writers.test.ts': {
    reads: SOURCE_TREES,
    why: 'scans every workspace src/ tree; the inventory test pins the tree list',
  },
  'dev/check-monitor-command.test.ts': { reads: [...MONITOR_COMMAND_SURFACES] },
  'dev/check-monitor-command.ts': { exempt: EXEMPT.source },
  'dev/check-ops-doc.test.ts': {
    reads: ['docs/reference/tooling/OPS_CLI_REFERENCE.md'],
    why: 'also reads packages/tooling/src/commands, which is package-local',
  },
  'dev/check-prompt-tags.test.ts': { reads: [...SCAN_ROOTS] },
  'dev/check-readme-classes.test.ts': { reads: ['README.md'] },
  'dev/check-readme.test.ts': {
    reads: [
      'README.md',
      'CONTRIBUTING.md',
      'docs/architecture.md',
      'docs/self-hosting.md',
      '.env.example',
      'package.json',
      'services/bot-client/src/commands',
      ...WORKSPACE_MANIFESTS,
    ],
    why:
      'also lists packages/ and services/ (inventory test) and existence-checks arbitrary ' +
      'README, CONTRIBUTING, architecture, and self-hosting guide link targets, which no root here can cover',
  },
  'dev/check-test-taxonomy.test.ts': { exempt: EXEMPT.tmpOnly },
  'dev/check-test-taxonomy.ts': { exempt: EXEMPT.source },
  'dev/find-dead-files.test.ts': { reads: ['package.json'] },
  'dev/ghReadPartsAgreement.test.ts': {
    reads: ['.claude/settings.json'],
    why: 'also reads packages/tooling/src/commands/gh.ts, which is package-local',
  },
  'dev/gitCommitPattern.test.ts': { reads: [HOOKS_DIR] },
  'dev/local-gate-caches.test.ts': { reads: ['.dependency-cruiser.cjs', 'turbo.json'] },
  'dev/main-required-checks.test.ts': { reads: ['.github/workflows/ci.yml'] },
  'dev/schema-audit.test.ts': { exempt: EXEMPT.tmpOnly },
  'dev/schema-audit.ts': { exempt: EXEMPT.source },
  'dev/settings-gh-wrappers.test.ts': {
    reads: [
      '.claude/settings.json',
      '.claude/rules',
      '.claude/skills',
      HOOKS_DIR,
      'docs/reference/tooling',
      'docs/reference/GITHUB_CLI_REFERENCE.md',
    ],
  },
  'dev/shellQuotes.test.ts': { reads: ['.claude/hooks/lib'] },
  'dev/stale-debug-audit.ts': { exempt: EXEMPT.source },
  'dev/tracker-commit.test.ts': { exempt: EXEMPT.gitOnly },
  'dev/tracker-commit.ts': { exempt: EXEMPT.gitOnly },
  'dev/workflow-job-contexts.test.ts': {
    reads: ['.github/workflows/ci.yml', 'codecov.yml', 'services/voice-engine/Dockerfile'],
  },
  'dev/worktree-transfer.test.ts': { exempt: EXEMPT.gitOnly },
  'dev/worktree-transfer.ts': { exempt: EXEMPT.gitOnly },
  'eslint/builder-import-allowlist.test.ts': { reads: Object.keys(BUILDER_IMPORT_ALLOWLIST) },
  'eslint/custom-id-split-allowlist.test.ts': {
    reads: [...Object.keys(CUSTOM_ID_SPLIT_ALLOWLIST), CUSTOM_ID_FAMILY_FACTORY_PATH],
  },
  'eslint/discord-timestamp-allowlist.test.ts': {
    reads: Object.keys(DISCORD_TIMESTAMP_ALLOWLIST),
  },
  'eslint/entity-glyph-allowlist.test.ts': { reads: Object.keys(ENTITY_GLYPH_ALLOWLIST) },
  'eslint/inline-bullet-allowlist.test.ts': { reads: Object.keys(INLINE_BULLET_ALLOWLIST) },
  'eslint/no-direct-memory-retire.test.ts': {
    reads: ['eslint.config.js'],
    why: 'resolves the real root ESLint config',
  },
  'eslint/no-message-metadata-rmw.test.ts': {
    reads: ['eslint.config.js'],
    why: 'resolves the real root ESLint config',
  },
  'eslint/raw-content-allowlist.test.ts': { reads: Object.keys(RAW_CONTENT_ALLOWLIST) },
  'gh/claudeCodeReviewSigMatched.test.ts': { reads: ['.github/workflows/claude-code-review.yml'] },
  'gh/reviewCheckRun.test.ts': { reads: ['.github/workflows/claude-code-review.yml'] },
  'mutation/mutation-scoped-diff.test.ts': { exempt: EXEMPT.fsMock },
  'mutation/mutation-scoped-diff.ts': { exempt: EXEMPT.source },
  'mutation/mutation-scoped.test.ts': { exempt: EXEMPT.fsMock },
  'mutation/mutation-scoped.ts': { exempt: EXEMPT.source },
  'node-version-pin.test.ts': {
    reads: [
      '.node-version',
      'package.json',
      'scripts/package.json',
      'tests/package.json',
      ...WORKSPACE_MANIFESTS,
      ...SERVICE_DOCKERFILES,
    ],
    why: 'also lists packages/ and services/; the inventory test pins those names',
  },
  'prompt/prompt-replay/rebuild.test.ts': { exempt: EXEMPT.tmpOnly },
  'prompt/prompt-replay/rebuild.ts': { exempt: EXEMPT.source },
  'release/migration-scan.ts': { exempt: EXEMPT.source },
  'release/premigrate.test.ts': {
    reads: ['prisma/migrations/20260814120000_collapse_reasoning_to_thinking/migration.sql'],
    why: 'node:fs is mocked; the real specimen migration is read through importActual',
  },
  'release/premigrate.ts': { exempt: EXEMPT.gitOnly },
  'resource/strykerProfile.test.ts': {
    reads: STRYKER_CONFIGS,
    why: 'probes packages/* and services/* for stryker.config.mjs; the inventory test pins the set',
  },
  'testing/tier-report.ts': { exempt: EXEMPT.source },
  'topology/coverageTopology.ts': {
    reads: [
      'services/api-gateway/src',
      'services/bot-client/src',
      'services/ai-worker/src',
      'tests/e2e/contracts',
    ],
    why: 'default scan roots, used by coverageTopology.test.ts',
  },
  'turbo-inputs-coverage.test.ts': { exempt: EXEMPT.scanner },
  'turbo-lint-build-edge.test.ts': { reads: ['eslint.config.js', 'turbo.json'] },
};

const REQUIRED_ROOTS: readonly string[] = [
  ...new Set([
    HOOKS_DIR,
    HUSKY_DIR,
    ...MONITOR_COMMAND_SURFACES,
    ...SCAN_ROOTS,
    ...SEARCH_ROOTS,
    ...SCAN_DIRS,
    ...Object.keys(RAW_CONTENT_ALLOWLIST),
    ...Object.keys(BUILDER_IMPORT_ALLOWLIST),
    ...Object.keys(ENTITY_GLYPH_ALLOWLIST),
    ...Object.keys(CUSTOM_ID_SPLIT_ALLOWLIST),
    ...Object.keys(DISCORD_TIMESTAMP_ALLOWLIST),
    COMMANDS_REL_DIR,
    OUTPUT_REL_PATH,
    ...Object.values(REPO_ESCAPE_MANIFEST).flatMap(entry => ('reads' in entry ? entry.reads : [])),
  ]),
];

interface TurboPackageConfig {
  tasks: Record<string, { inputs?: string[] }>;
}

const turboConfig = JSON.parse(
  readFileSync(path.join(packageRoot, 'turbo.json'), 'utf-8')
) as TurboPackageConfig;

/**
 * A glob covers a root when the glob's static prefix (everything before the
 * first wildcard, $TURBO_ROOT$ stripped) equals the root or is an ancestor
 * directory of it — AND the glob's wildcard tail carries no literal filter
 * (e.g. `*.md`), because a suffix-filtered glob only invalidates on matching
 * files, not on ANY change under the root. Deliberately one-directional: a
 * NARROWER glob than the root (e.g. `docs/x/**` for root `docs`) does not
 * count as coverage either.
 */
function coversRoot(glob: string, root: string): boolean {
  let base = glob.replace(/^\$TURBO_ROOT\$\//, '');
  const wildcard = base.indexOf('*');
  if (wildcard !== -1) {
    // Anything in the tail besides wildcards and separators is a filter
    // (an extension or filename fragment) — partial coverage, not coverage.
    const tail = base.slice(wildcard);
    if (/[^*/]/.test(tail)) {
      return false;
    }
    base = base.slice(0, wildcard);
  }
  base = base.replace(/\/$/, '');
  return root === base || root.startsWith(`${base}/`);
}

/** What the scan found in one file's text. */
interface ScanResult {
  /** Human-readable signal names, for failure messages. */
  signals: string[];
  /** Joined climbs at or past the threshold that continue into a path segment. */
  literals: { climb: number; tail: string }[];
}

/**
 * Scan one file's text for signs that it reaches outside `packages/tooling`.
 * `depth` is the number of directories between `src/` and the file; a path
 * leaves the package after `depth + 2` parent steps (up to `src/`, then
 * `tooling/`, then `packages/`). Bare `rev-parse` and `process.cwd()` are
 * deliberately not signals: git calls are mocked and turbo runs tests with the
 * package as cwd.
 */
function scanSource(source: string, depth: number): ScanResult {
  const threshold = depth + 2;
  const signals: string[] = [];
  const literals: ScanResult['literals'] = [];

  // A joined run such as `../../../../prisma/x.json`: every `../` hop plus a
  // final `..` that is not the start of a longer name or an ellipsis.
  for (const match of source.matchAll(/(?<![\w./])(?:\.\.\/)*\.\.(?![\w.])/g)) {
    const climb = match[0].split('/').length;
    if (climb < threshold) continue;
    signals.push(`relative climb of ${climb}`);
    const rest = source.slice(match.index + match[0].length);
    const tail = rest.startsWith('/') ? (/^\/([^'"`\s),]*)/.exec(rest)?.[1] ?? '') : '';
    literals.push({ climb, tail });
  }

  // Segmented form: resolve(x, '..', '..', '..', '..').
  for (const match of source.matchAll(/(?:(['"])\.\.\1\s*,\s*)*(['"])\.\.\2/g)) {
    const climb = match[0].match(/\.\./g)?.length ?? 0;
    if (climb >= threshold) signals.push(`segmented climb of ${climb}`);
  }

  if (/\b(?:repoRoot|REPO_ROOT)\b/.test(source)) signals.push('repo-root identifier');
  if (source.includes('show-toplevel')) signals.push('show-toplevel');
  return { signals, literals };
}

/** Every `*.ts` file under `dir` (relative, forward-slashed), skipping generated and fixture trees. */
function listTsFiles(dir: string, prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (['generated', '__fixtures__', 'test-fixtures'].includes(entry.name)) continue;
      found.push(...listTsFiles(dir, rel));
    } else if (entry.name.endsWith('.ts')) {
      found.push(rel);
    }
  }
  return found.sort();
}

function scanTooling(): Map<string, ScanResult> {
  const results = new Map<string, ScanResult>();
  for (const rel of listTsFiles(srcRoot)) {
    const depth = rel.split('/').length - 1;
    const scan = scanSource(readFileSync(path.join(srcRoot, rel), 'utf-8'), depth);
    if (scan.signals.length > 0) results.set(rel, scan);
  }
  return results;
}

/** The repo-relative path a static climb literal resolves to from `relFile`. */
function resolveClimb(relFile: string, climb: number, tail: string): string {
  const fileDir = path.posix.dirname(`${SRC_REL}/${relFile}`);
  return path.posix.normalize(path.posix.join(fileDir, '../'.repeat(climb), tail));
}

describe.each(['test', 'test:coverage'])('turbo.json %s inputs', taskName => {
  it('cover every live-swept repo tree the guard tests read', () => {
    const inputs = turboConfig.tasks[taskName]?.inputs ?? [];
    // Only root-relative globs guard cross-package reads; $TURBO_DEFAULT$
    // covers this package's own files.
    const rootGlobs = inputs.filter(g => g.startsWith('$TURBO_ROOT$/'));
    const uncovered = REQUIRED_ROOTS.filter(root => !rootGlobs.some(g => coversRoot(g, root)));
    expect(
      uncovered,
      `turbo.json "${taskName}" inputs miss live-swept roots — add $TURBO_ROOT$ globs`
    ).toEqual([]);
  });
});

describe('repo-escape manifest', () => {
  const scanned = scanTooling();

  it('classifies every file that reaches outside the package', () => {
    const unclassified = [...scanned.entries()]
      .filter(([rel]) => !(rel in REPO_ESCAPE_MANIFEST))
      .map(([rel, scan]) => `${rel} (${[...new Set(scan.signals)].join(', ')})`);
    expect(
      unclassified,
      'unclassified repo-escaping files — classify in REPO_ESCAPE_MANIFEST: reads (and add a ' +
        'turbo.json $TURBO_ROOT$ glob) or exempt with a reason'
    ).toEqual([]);
  });

  it('has no stale entries: every key exists on disk and still signals', () => {
    const stale = Object.keys(REPO_ESCAPE_MANIFEST).filter(
      rel => !existsSync(path.join(srcRoot, rel)) || !scanned.has(rel)
    );
    expect(stale, 'stale REPO_ESCAPE_MANIFEST entries — remove or fix the key').toEqual([]);
  });

  it('gives every reads entry at least one root and every exempt entry a reason', () => {
    const malformed = Object.entries(REPO_ESCAPE_MANIFEST)
      .filter(([, entry]) =>
        'reads' in entry ? entry.reads.length === 0 : entry.exempt.trim() === ''
      )
      .map(([rel]) => rel);
    expect(malformed).toEqual([]);
  });

  it('lists only roots that exist in the repository', () => {
    const missing = REQUIRED_ROOTS.filter(root => !existsSync(path.join(repoRoot, root)));
    expect(missing, 'REQUIRED_ROOTS entries with no file or directory on disk').toEqual([]);
  });

  it('covers every static climb literal with a reads root of the same file', () => {
    // Only literals that END in a concrete path are resolvable; a tail built
    // with an interpolation (`${rel}`) is skipped, so a file that composes its
    // path at runtime relies on its reads list being complete (not verified here).
    const uncovered: string[] = [];
    for (const [rel, scan] of scanned) {
      const entry = REPO_ESCAPE_MANIFEST[rel];
      if (entry === undefined || !('reads' in entry)) continue;
      for (const { climb, tail } of scan.literals) {
        if (tail === '' || tail.includes('${')) continue;
        const resolved = resolveClimb(rel, climb, tail);
        const covered = entry.reads.some(root => coversRoot(`$TURBO_ROOT$/${root}`, resolved));
        if (!covered) uncovered.push(`${rel}: ../ x${climb} + ${tail} -> ${resolved}`);
      }
    }
    expect(uncovered, 'climb literals not covered by the file’s reads roots').toEqual([]);
  });

  it('pins the enumerated workspace inventories to the directories on disk', () => {
    const dirs = (rel: string): string[] =>
      readdirSync(path.join(repoRoot, rel), { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort();
    expect(dirs('packages')).toEqual([...OTHER_PACKAGES, 'tooling'].sort());
    expect(dirs('services')).toEqual([...SERVICES].sort());
    const present = (roots: readonly string[]): string[] =>
      roots.filter(root => existsSync(path.join(repoRoot, root)));
    // Every enumerated tree/manifest exists, and nothing on disk is missing from the lists.
    expect(present(SOURCE_TREES)).toEqual([...SOURCE_TREES]);
    expect(present(WORKSPACE_MANIFESTS)).toEqual([...WORKSPACE_MANIFESTS]);
    expect(present(SERVICE_DOCKERFILES)).toEqual([...SERVICE_DOCKERFILES]);
    const onDisk = (group: 'packages' | 'services', leaf: string): string[] =>
      dirs(group)
        .filter(name => !(group === 'packages' && name === 'tooling'))
        .map(name => `${group}/${name}/${leaf}`)
        .filter(root => existsSync(path.join(repoRoot, root)));
    expect([...onDisk('packages', 'src'), ...onDisk('services', 'src')]).toEqual([...SOURCE_TREES]);
    expect([...onDisk('packages', 'package.json'), ...onDisk('services', 'package.json')]).toEqual([
      ...WORKSPACE_MANIFESTS,
    ]);
    expect([
      ...onDisk('packages', 'stryker.config.mjs'),
      ...onDisk('services', 'stryker.config.mjs'),
    ]).toEqual([...STRYKER_CONFIGS]);
  });
});

describe('scanSource', () => {
  it('signals a joined climb at the threshold and not below it (depth 0)', () => {
    expect(scanSource("read('../x')", 0).signals).toEqual([]);
    expect(scanSource("read('../../x')", 0).signals).toEqual(['relative climb of 2']);
  });

  it('signals a joined climb at the threshold and not below it (depth 1)', () => {
    expect(scanSource("read('../../x')", 1).signals).toEqual([]);
    expect(scanSource("read('../../..')", 1).signals).toEqual(['relative climb of 3']);
    expect(scanSource("read('../../../x')", 1).signals).toEqual(['relative climb of 3']);
  });

  it('signals a segmented climb of enough consecutive parent arguments', () => {
    expect(scanSource("resolve(here, '..', '..', '..', '..')", 2).signals).toEqual([
      'segmented climb of 4',
    ]);
    expect(scanSource("resolve(here, '..', '..', '..')", 2).signals).toEqual([]);
  });

  it('signals a new URL template climb and records its interpolated tail', () => {
    const result = scanSource('new URL(`../../../../${rel}`, import.meta.url)', 1);
    expect(result.signals).toEqual(['relative climb of 4']);
    expect(result.literals).toEqual([{ climb: 4, tail: '${rel}' }]);
  });

  it('records the concrete tail of a joined climb', () => {
    const result = scanSource("new URL('../../../../prisma/drift-ignore.json', base)", 1);
    expect(result.literals).toEqual([{ climb: 4, tail: 'prisma/drift-ignore.json' }]);
  });

  it('signals the repo-root identifiers on word boundaries', () => {
    expect(scanSource('run(repoRoot, x)', 0).signals).toEqual(['repo-root identifier']);
    expect(scanSource('run(x, REPO_ROOT)', 0).signals).toEqual(['repo-root identifier']);
    expect(scanSource('const repoRoots = []', 0).signals).toEqual([]);
  });

  it('signals show-toplevel but not bare rev-parse or process.cwd()', () => {
    expect(scanSource("git('rev-parse', '--show-toplevel')", 0).signals).toEqual(['show-toplevel']);
    expect(scanSource("git('rev-parse', 'HEAD')", 0).signals).toEqual([]);
    expect(scanSource('const here = process.cwd()', 0).signals).toEqual([]);
  });

  it('does not treat a spread or an ellipsis as a climb', () => {
    expect(scanSource('const all = [...a, ...b]; // wait...', 0).signals).toEqual([]);
  });
});

describe('coversRoot', () => {
  it('accepts an exact-file glob for that file', () => {
    expect(coversRoot('$TURBO_ROOT$/.github/workflows/ci.yml', '.github/workflows/ci.yml')).toBe(
      true
    );
  });

  it('accepts a directory glob for the directory and its descendants', () => {
    expect(coversRoot('$TURBO_ROOT$/docs/**', 'docs')).toBe(true);
    expect(coversRoot('$TURBO_ROOT$/docs/**', 'docs/reference')).toBe(true);
  });

  it('rejects a narrower glob than the root', () => {
    expect(coversRoot('$TURBO_ROOT$/docs/x/**', 'docs')).toBe(false);
  });

  it('rejects a sibling that merely shares the prefix string', () => {
    expect(coversRoot('$TURBO_ROOT$/docs/**', 'docs-internal')).toBe(false);
  });

  it('rejects a suffix-filtered glob — it only invalidates on matching files', () => {
    expect(coversRoot('$TURBO_ROOT$/docs/**/*.md', 'docs')).toBe(false);
    expect(coversRoot('$TURBO_ROOT$/docs/**/*.md', 'docs/reference')).toBe(false);
  });
});
