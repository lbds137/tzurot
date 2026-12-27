/**
 * Environment Runner Utility
 *
 * Provides environment-aware execution of database operations.
 * - 'local': Uses DATABASE_URL from .env file
 * - 'dev': Fetches DATABASE_PUBLIC_URL from Railway dev environment
 * - 'prod': Fetches DATABASE_PUBLIC_URL from Railway prod environment
 */

import { spawn, execFileSync } from 'node:child_process';
import chalk from 'chalk';

import { UsageError } from './errors.js';

export type Environment = 'local' | 'dev' | 'prod';

export type RemoteEnvironment = Exclude<Environment, 'local'>;

const VALID_ENVIRONMENTS = new Set<string>(['local', 'dev', 'prod']);

/**
 * Check if a string is a valid Environment value.
 * Used for early runtime validation since CAC passes raw user input.
 */
function isValidEnvironment(env: string): env is Environment {
  return VALID_ENVIRONMENTS.has(env);
}

/**
 * npm_config_* vars that npx needs to function correctly.
 * All others (injected by pnpm) are stripped to suppress
 * "Unknown env config" warnings from npm/npx.
 */
const NPM_CONFIG_KEEP = new Set(['npm_config_user_agent']);

/**
 * Build a clean environment for spawned child processes.
 * Strips pnpm-injected npm_config_* / pnpm_config_* vars that cause
 * noisy "Unknown env config" warnings from npm/npx.
 */
export function cleanEnvForNpx(extraVars?: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('pnpm_config_')) continue;
    if (lower.startsWith('npm_config_') && !NPM_CONFIG_KEEP.has(lower)) continue;
    env[key] = value;
  }
  if (extraVars) {
    Object.assign(env, extraVars);
  }
  return env;
}

/**
 * Check if Railway CLI is installed and authenticated
 */
export function checkRailwayCli(): boolean {
  try {
    execFileSync('railway', ['whoami'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the Railway environment name from our shorthand
 */
export function getRailwayEnvName(env: Environment): string {
  switch (env) {
    case 'dev':
      return 'development';
    case 'prod':
      return 'production';
    default:
      throw new Error(`Cannot map '${env}' to Railway environment`);
  }
}

/**
 * Resolve the DATABASE_URL for any environment: the local `.env` value for
 * 'local', the Railway public proxy URL for 'dev'/'prod'. Shared by the
 * DB-reading inspection tools (inspect:tts-configs, cache:prefix-diff).
 */
export function resolveDatabaseUrl(env: Environment): string {
  if (env === 'local') {
    const local = process.env.DATABASE_URL;
    if (local === undefined || local.length === 0) {
      throw new Error('DATABASE_URL not set in local environment');
    }
    return local;
  }
  return getRailwayDatabaseUrl(env);
}

/**
 * Fetch DATABASE_PUBLIC_URL from Railway for a given environment
 *
 * Uses the pgvector service which has the public proxy URL configured.
 */
export function getRailwayDatabaseUrl(env: RemoteEnvironment, timeoutMs?: number): string {
  const railwayEnv = getRailwayEnvName(env);

  try {
    console.log(chalk.dim(`Fetching database URL from Railway ${railwayEnv}...`));

    // Use execFileSync with array args to prevent command injection.
    // The `timeout` option is spread in only when the caller asked for a bound,
    // so an unbounded caller's option object is unchanged. On expiry
    // execFileSync throws, and the catch below wraps it into the same
    // "Failed to fetch database URL" error every other fetch failure produces.
    const result = execFileSync(
      'railway',
      ['variables', '--environment', railwayEnv, '--service', 'pgvector', '--json'],
      {
        stdio: 'pipe',
        encoding: 'utf-8',
        ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
      }
    );

    const variables = JSON.parse(result) as Record<string, string>;
    const publicUrl = variables.DATABASE_PUBLIC_URL;

    if (!publicUrl) {
      throw new Error(`DATABASE_PUBLIC_URL not found in Railway ${railwayEnv} environment`);
    }

    return publicUrl;
  } catch (error) {
    if (error instanceof Error && error.message.includes('DATABASE_PUBLIC_URL not found')) {
      throw error;
    }
    throw new Error(
      `Failed to fetch database URL from Railway: ${error instanceof Error ? error.message : 'Unknown error'}`,
      { cause: error }
    );
  }
}

/** The shape every spawned-command runner in this module resolves with. */
interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Spawn a command, stream its output through this process, and collect it.
 *
 * `timeoutMs` is OPTIONAL and unset by default: without it the child runs
 * unbounded, which is what `migrate deploy` and other minutes-long database
 * operations need. When it IS set and the child is still running at expiry,
 * the child is killed and the promise REJECTS — callers that gate on the
 * result (rather than on an exit code) route a rejection to their own
 * fail-closed path, and the message names both the bound and the command so
 * the operator sees which call stalled.
 *
 * SECURITY: shell: false ensures args are passed directly without shell interpretation.
 */
function spawnCollecting(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs?: number
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: false,
      env,
    });

    let stdout = '';
    let stderr = '';
    let timer: NodeJS.Timeout | undefined;
    let settled = false;

    // Clearing on every exit path is what keeps a finished command from
    // holding the event loop open until the (possibly long) bound elapses.
    const clearTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        settled = true;
        timer = undefined;
        proc.kill();
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}`));
      }, timeoutMs);
    }

    proc.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
      process.stdout.write(data);
    });

    proc.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
      process.stderr.write(data);
    });

    proc.on('close', code => {
      clearTimer();
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, exitCode: code ?? 0 });
    });

    proc.on('error', err => {
      clearTimer();
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Run a command with Railway database URL injected
 *
 * Fetches the public database URL from Railway and runs the command locally.
 *
 * @param env - Railway environment ('dev' or 'prod')
 * @param command - The executable to run (e.g., 'npx')
 * @param args - Arguments to pass to the command (e.g., ['prisma', 'migrate', 'deploy'])
 * @param timeoutMs - Optional bound on BOTH the Railway URL fetch and the spawned
 *   command. Omit it (the default) for long-running operations like `migrate deploy`.
 * @param extraVars - Optional additional variables (already resolved) to inject
 *   into the child's environment alongside `DATABASE_URL`. Never printed or logged.
 *
 * SECURITY: Uses shell: false with explicit array arguments to prevent command injection.
 * The command and args are passed directly to the process, not through a shell.
 */
export async function runWithRailway(
  env: RemoteEnvironment,
  command: string,
  args: string[] = [],
  timeoutMs?: number,
  extraVars?: Record<string, string>
): Promise<CommandResult> {
  const databaseUrl = getRailwayDatabaseUrl(env, timeoutMs);

  return spawnCollecting(
    command,
    args,
    cleanEnvForNpx({ DATABASE_URL: databaseUrl, ...extraVars }),
    timeoutMs
  );
}

/**
 * Known safe Prisma subcommands that can be executed
 * SECURITY: Only allow known commands to prevent injection via the command parameter
 */
const ALLOWED_PRISMA_COMMANDS = [
  'migrate',
  'db',
  'generate',
  'studio',
  'validate',
  'format',
] as const;

/**
 * Execute a Prisma command in the specified environment
 *
 * @param env - Environment to run in ('local', 'dev', or 'prod')
 * @param command - Prisma subcommand (must be one of ALLOWED_PRISMA_COMMANDS)
 * @param args - Additional arguments to pass to the command
 * @param timeoutMs - Optional bound on the Prisma invocation (and, for dev/prod, on
 *   the Railway URL fetch preceding it). Omit it — the default — for `migrate deploy`
 *   and anything else that legitimately runs for minutes; pass it for short read-only
 *   calls like `migrate status` that must not hang a release flow.
 *
 * SECURITY: Uses shell: false with explicit array arguments to prevent command injection.
 * The command parameter is validated against a whitelist of known safe commands.
 */
export async function runPrismaCommand(
  env: Environment,
  command: string,
  args: string[] = [],
  timeoutMs?: number
): Promise<CommandResult> {
  // SECURITY: Validate command is a known safe value
  if (!ALLOWED_PRISMA_COMMANDS.includes(command as (typeof ALLOWED_PRISMA_COMMANDS)[number])) {
    throw new Error(
      `Invalid Prisma command: "${command}". Allowed: ${ALLOWED_PRISMA_COMMANDS.join(', ')}`
    );
  }

  // Build explicit array of arguments (no shell interpolation)
  const prismaArgs = ['prisma', command, ...args];

  if (env === 'local') {
    // Run directly with local DATABASE_URL
    return spawnCollecting('npx', prismaArgs, cleanEnvForNpx(), timeoutMs);
  } else {
    // Run via Railway environment with injected DATABASE_URL
    return runWithRailway(env, 'npx', prismaArgs, timeoutMs);
  }
}

/**
 * Validate environment before running database operations.
 *
 * Checks:
 * 1. The env string is a valid value (CAC passes raw user input)
 * 2. For 'local': DATABASE_URL is set
 * 3. For 'dev'/'prod': Railway CLI is authenticated
 */
export function validateEnvironment(env: string): void {
  // A bad --env is an operator typo, so it throws for the top-level handler to
  // render as one line. The two checks below are NOT: a missing DATABASE_URL or
  // an unauthenticated Railway CLI are operational preconditions, which keep
  // their own reporting (see utils/errors.ts on the distinction).
  if (!isValidEnvironment(env)) {
    throw new UsageError(
      `Invalid environment: "${String(env)}" — valid values: ${[...VALID_ENVIRONMENTS].join(', ')}`
    );
  }

  if (env === 'local') {
    if (!process.env.DATABASE_URL) {
      console.error(chalk.yellow('⚠️  DATABASE_URL not set in .env'));
      console.error(chalk.dim('   Use --env dev or --env prod to fetch URL from Railway'));
      console.error(chalk.dim('   Example: pnpm ops db:status --env dev'));
      process.exit(1);
    }
    return;
  }

  // Check Railway CLI for dev/prod
  if (!checkRailwayCli()) {
    console.error(chalk.red('❌ Railway CLI not authenticated'));
    console.error(chalk.dim('   Run: railway login'));
    process.exit(1);
  }
}

/**
 * Display environment info banner.
 * Validates the environment string at runtime (CAC passes raw user input).
 */
export function showEnvironmentBanner(env: Environment): void {
  const envColors: Record<Environment, typeof chalk.green> = {
    local: chalk.blue,
    dev: chalk.yellow,
    prod: chalk.red,
  };

  const envLabels: Record<Environment, string> = {
    local: 'LOCAL',
    dev: 'RAILWAY DEV',
    prod: 'RAILWAY PROD',
  };

  const color = envColors[env];
  const label = envLabels[env];

  console.log(color(`\n🗄️  Environment: ${label}`));
  console.log(color('─'.repeat(40)));
}

/** Prompt for the production confirmation phrase (internal — see below). */
async function promptProductionConfirmation(operation: string): Promise<boolean> {
  const readline = await import('node:readline');
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise(resolve => {
    console.log(chalk.red.bold('\n⚠️  PRODUCTION DATABASE OPERATION'));
    console.log(chalk.red(`You are about to ${operation} on PRODUCTION.`));
    console.log(chalk.dim('This action may be irreversible.\n'));

    rl.question(chalk.yellow('Type "yes" to confirm: '), answer => {
      rl.close();
      resolve(answer.toLowerCase() === 'yes');
    });
  });
}

/**
 * The production gate: prompts, and on decline prints the cancellation and
 * EXITS the process (code 0 — declining is a deliberate no-op, morally
 * Ctrl-C at the prompt). Returns only when the operator confirmed.
 *
 * Deliberately not a boolean API: the predecessor returned `confirmed` and
 * one caller shipped without checking it, making the prod gate decorative.
 * A gate a caller can hold wrong isn't a gate — this shape makes the
 * discarded-result bug unrepresentable.
 *
 * Each caller found by grepping `requireProductionConfirmation(` in
 * packages/tooling/src (ten at the time of writing) skips this call under a
 * `--force`-style flag, so a non-interactive stdin reaching it is a script
 * or CI invocation that omitted the flag. Not pinned by a test: a new caller
 * without such a flag now fails fast here in a non-TTY instead of hanging.
 */
export async function requireProductionConfirmation(operation: string): Promise<void> {
  // Without this guard, readline's `question()` below waits on input that
  // never arrives on a non-interactive stdin — observed manually as an
  // unsettled top-level await (Node exits 13), not something this module's
  // own tests can pin as a "hang". Same shape as db:safe-migrate's
  // non-interactive guard (create-safe-migration.ts's resolveMigrationName).
  if (process.stdin.isTTY !== true) {
    console.error(
      chalk.red(`❌ Confirmation required to ${operation}, but stdin is not a terminal`)
    );
    console.error(chalk.dim('   Re-run with --force to skip the confirmation prompt'));
    process.exit(1);
  }
  const confirmed = await promptProductionConfirmation(operation);
  if (!confirmed) {
    console.log(chalk.yellow('\nOperation cancelled.'));
    process.exit(0);
  }
}
