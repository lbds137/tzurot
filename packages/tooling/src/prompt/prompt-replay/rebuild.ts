/**
 * `prompt:replay rebuild` — orchestrates ai-worker's `rebuildPromptSample.ts`
 * over the dev/local DB (either against an existing `--from-sample` exact
 * sample or mining >7d `conversation_history`), optionally checking out an
 * arbitrary `--ref <git-ref>` into a detached temporary worktree so prompt
 * assembly changes can be compared across commits without mutating the working
 * tree.
 *
 * Workspace-package boundary for `--ref <git-ref>`: the detached worktree
 * checks out and dynamically imports `services/ai-worker/src/` from `<git-ref>`,
 * while workspace packages (`@tzurot/common-types`, `@tzurot/identity`, etc.)
 * resolve via symlinked `node_modules` / `dist` from the main checkout's `HEAD`
 * (recorded in `rebuildMeta.workspacePackagesCommit`; that SHA is the main
 * tree's committed state only — uncommitted edits and unbuilt `dist` are not
 * captured, so a clean, freshly built main tree is assumed).
 *
 * Output is LOCAL-ONLY (`reports/`, mode 0700 dir / 0600 file). Never targets
 * production. Never prints prompt content or user IDs.
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

import { cleanEnvForNpx, resolveDatabaseUrl, type Environment } from '../../utils/env-runner.js';
import { UsageError } from '../../utils/errors.js';
import { compareSamples, formatParitySummary, type SampleParityReport } from './parity.js';
import { localDateStamp } from './save.js';
import type { SampleFile } from './types.js';

const DEFAULT_OUT_DIR = 'reports/prompt-replay';
const REBUILD_SCRIPT_REL = join(
  'services',
  'ai-worker',
  'src',
  'scripts',
  'rebuildPromptSample.ts'
);

export type RealMessagesMode = 'auto' | 'true' | 'false';

export type SpawnRebuildScriptFn = (
  scriptPath: string,
  scriptArgs: string[],
  env: NodeJS.ProcessEnv,
  cwd: string
) => Promise<{ exitCode: number }>;

export interface RebuildReplaySampleOptions {
  env: string;
  ownerDiscordId: string;
  fromSamplePath?: string;
  days?: number;
  personalities?: string[];
  limit?: number;
  realMessages?: RealMessagesMode;
  omitEnrichments?: boolean;
  skipEmbeddings?: boolean;
  ref?: string;
  outPath?: string;
  parityOutPath?: string;
  /** Base dir for gitignored reports/ path enforcement (defaults to cwd). */
  outRoot?: string;
  /** Repo root for script resolution and git worktree ops (defaults to cwd). */
  repoRoot?: string;
  /** Injectable DB URL resolver seam for unit tests. */
  resolveDbUrl?: (env: Environment) => string;
  /** Injectable child-process seam for unit tests. */
  spawnScript?: SpawnRebuildScriptFn;
}

export interface RebuildReplaySampleResult {
  outPath: string;
  sourceRef: string;
  parityReport?: SampleParityReport;
  parityOutPath?: string;
}

function assertReportsPath(rawPath: string, flagName: string, root: string): string {
  const resolved = resolve(root, rawPath);
  const reportsRoot = `${resolve(root, 'reports')}${sep}`;
  if (!resolved.startsWith(reportsRoot)) {
    throw new UsageError(`${flagName} must resolve under reports/ (gitignored), got: ${rawPath}`);
  }
  return resolved;
}

function defaultSpawnScript(
  scriptPath: string,
  scriptArgs: string[],
  env: NodeJS.ProcessEnv,
  cwd: string
): Promise<{ exitCode: number }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('npx', ['tsx', scriptPath, ...scriptArgs], {
      cwd,
      env,
      stdio: 'inherit',
      shell: false,
    });
    child.on('error', reject);
    child.on('close', code => {
      resolvePromise({ exitCode: code ?? 1 });
    });
  });
}

/**
 * Enforce that `prompt:replay rebuild` targets `local` or `dev` only, returning
 * the narrowed environment literal. Shared by the CLI command router
 * (`commands/prompt.ts`) and `rebuildReplaySample`.
 */
export function assertLocalOrDevRebuildEnv(env: string | undefined): 'local' | 'dev' {
  if (env !== 'local' && env !== 'dev') {
    throw new UsageError(
      `prompt:replay rebuild refuses --env ${String(env)} — rebuilding targets local|dev only; ` +
        'prod access is forbidden.'
    );
  }
  return env;
}

interface RefWorktreeHandle {
  sha: string;
  workspacePackagesCommit: string;
  aiWorkerRoot: string;
  cleanup: () => void;
}

function symlinkIfPresent(src: string, dst: string): void {
  if (!existsSync(src) || existsSync(dst)) {
    return;
  }
  mkdirSync(dirname(dst), { recursive: true });
  symlinkSync(src, dst, 'dir');
}

function createRefWorktree(repoRoot: string, ref: string): RefWorktreeHandle {
  let sha: string;
  try {
    sha = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new UsageError(`--ref "${ref}" could not be resolved to a commit in ${repoRoot}`);
  }
  const workspacePackagesCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  const wtParent = mkdtempSync(join(tmpdir(), 'tzurot-prompt-rebuild-'));
  const wtDir = join(wtParent, 'wt');
  const cleanup = (): void => {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], {
        cwd: repoRoot,
        stdio: 'pipe',
      });
    } catch {
      // Fallback removal below handles partially created worktrees.
    }
    rmSync(wtParent, { recursive: true, force: true });
  };

  try {
    execFileSync('git', ['worktree', 'add', '--detach', wtDir, sha], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    symlinkIfPresent(join(repoRoot, 'node_modules'), join(wtDir, 'node_modules'));
    symlinkIfPresent(
      join(repoRoot, 'services', 'ai-worker', 'node_modules'),
      join(wtDir, 'services', 'ai-worker', 'node_modules')
    );
  } catch (error) {
    cleanup();
    throw error;
  }

  return {
    sha,
    workspacePackagesCommit,
    aiWorkerRoot: join(wtDir, 'services', 'ai-worker'),
    cleanup,
  };
}

function buildScriptArgs(
  options: RebuildReplaySampleOptions,
  resolvedOut: string,
  env: 'local' | 'dev',
  worktree: RefWorktreeHandle | undefined
): string[] {
  const args: string[] = ['--owner', options.ownerDiscordId, '--out', resolvedOut, '--env', env];
  if (options.fromSamplePath !== undefined) {
    args.push('--from-sample', resolve(options.outRoot ?? process.cwd(), options.fromSamplePath));
  }
  if (options.days !== undefined) {
    args.push('--days', String(options.days));
  }
  if (options.personalities !== undefined && options.personalities.length > 0) {
    args.push('--personalities', options.personalities.join(','));
  }
  if (options.limit !== undefined) {
    args.push('--limit', String(options.limit));
  }
  if (options.realMessages !== undefined) {
    args.push('--real-messages', options.realMessages);
  }
  if (options.omitEnrichments === true) {
    args.push('--omit-enrichments');
  }
  if (options.skipEmbeddings === true) {
    args.push('--skip-embeddings');
  }
  if (worktree !== undefined) {
    args.push(
      '--ai-worker-root',
      worktree.aiWorkerRoot,
      '--source-ref',
      worktree.sha,
      '--workspace-packages-commit',
      worktree.workspacePackagesCommit
    );
  }
  return args;
}

function enforceOutputPermissions(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  chmodSync(dirname(filePath), 0o700);
  chmodSync(filePath, 0o600);
}

interface ResolvedRebuildInputs {
  env: 'local' | 'dev';
  repoRoot: string;
  resolvedOut: string;
  resolvedParityOut?: string;
  resolvedFromSample?: string;
}

function resolveRebuildInputs(options: RebuildReplaySampleOptions): ResolvedRebuildInputs {
  const env = assertLocalOrDevRebuildEnv(options.env);
  if (options.parityOutPath !== undefined && options.fromSamplePath === undefined) {
    throw new UsageError('--parity-out requires --from-sample <file> to compare against.');
  }
  const outRoot = options.outRoot ?? process.cwd();
  const repoRoot = options.repoRoot ?? process.cwd();
  const rawOut = options.outPath ?? join(DEFAULT_OUT_DIR, `rebuilt-${localDateStamp()}.json`);
  const resolvedOut = assertReportsPath(rawOut, '--out', outRoot);
  const resolvedParityOut =
    options.parityOutPath !== undefined
      ? assertReportsPath(options.parityOutPath, '--parity-out', outRoot)
      : undefined;
  const resolvedFromSample =
    options.fromSamplePath !== undefined ? resolve(outRoot, options.fromSamplePath) : undefined;
  if (resolvedFromSample !== undefined && !existsSync(resolvedFromSample)) {
    throw new UsageError(`--from-sample file not found: ${options.fromSamplePath}`);
  }
  return { env, repoRoot, resolvedOut, resolvedParityOut, resolvedFromSample };
}

/**
 * Rebuild a replay sample from dev/local DB history or an existing exact sample.
 */
export async function rebuildReplaySample(
  options: RebuildReplaySampleOptions
): Promise<RebuildReplaySampleResult> {
  const { env, repoRoot, resolvedOut, resolvedParityOut, resolvedFromSample } =
    resolveRebuildInputs(options);

  const databaseUrl = (options.resolveDbUrl ?? resolveDatabaseUrl)(env);
  const worktree = options.ref !== undefined ? createRefWorktree(repoRoot, options.ref) : undefined;
  const scriptPath = join(repoRoot, REBUILD_SCRIPT_REL);
  const spawnFn = options.spawnScript ?? defaultSpawnScript;

  try {
    mkdirSync(dirname(resolvedOut), { recursive: true, mode: 0o700 });
    chmodSync(dirname(resolvedOut), 0o700);

    const scriptArgs = buildScriptArgs(options, resolvedOut, env, worktree);
    const childEnv = cleanEnvForNpx({ DATABASE_URL: databaseUrl });
    const { exitCode } = await spawnFn(scriptPath, scriptArgs, childEnv, repoRoot);
    if (exitCode !== 0) {
      throw new Error(`rebuildPromptSample exited with code ${exitCode}`);
    }
    enforceOutputPermissions(resolvedOut);
  } finally {
    worktree?.cleanup();
  }

  let parityReport: SampleParityReport | undefined;
  if (resolvedFromSample !== undefined) {
    const exactSample = JSON.parse(readFileSync(resolvedFromSample, 'utf-8')) as SampleFile;
    const rebuiltSample = JSON.parse(readFileSync(resolvedOut, 'utf-8')) as SampleFile;
    parityReport = compareSamples(exactSample, rebuiltSample);
    console.log(formatParitySummary(parityReport));
    if (resolvedParityOut !== undefined) {
      mkdirSync(dirname(resolvedParityOut), { recursive: true, mode: 0o700 });
      chmodSync(dirname(resolvedParityOut), 0o700);
      writeFileSync(resolvedParityOut, `${JSON.stringify(parityReport, null, 2)}\n`, {
        mode: 0o600,
      });
      chmodSync(resolvedParityOut, 0o600);
    }
  }

  return {
    outPath: resolvedOut,
    sourceRef: worktree?.sha ?? 'working-tree',
    parityReport,
    parityOutPath: resolvedParityOut,
  };
}
