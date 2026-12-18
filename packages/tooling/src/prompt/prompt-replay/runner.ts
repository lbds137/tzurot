/**
 * `prompt:replay run` — replay saved turns EXACTLY as logged against the
 * z.ai plan endpoint (the owner's flat-rate coding plan; the `zai-coding`
 * provider, base URL from `AI_ENDPOINTS.ZAI_CODING_BASE_URL`, key
 * `ZAI_CODING_API_KEY` fetched at runtime, never printed or stored).
 *
 * Per turn the base replays TWICE (the noise floor is mandatory — the
 * base-vs-base diff is how variant deltas get read), plus each variant
 * `--repeats` times, sequentially. One retry after a 30 s sleep on a failed
 * call. Output: `reports/prompt-replay/run-<label>/` — one JSONL per arm
 * (mode 0600), a `manifest.json` for resume. Console prints counts, paths,
 * latencies — never message content, never replies.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { UsageError } from '../../utils/errors.js';
import { createZaiClient, resolveApiKey, type CallParams, type ReplayClient } from './client.js';
import { readJsonlRows } from './jsonl.js';
import type { ReplayMessage, RunRow, SampleFile, SavedTurn, VariantsFile } from './types.js';
import {
  applyVariantToTurn,
  assertValidVariantName,
  baseMessagesForTurn,
  NAME_SAFE_PATTERN,
  preflightVariants,
  type PreflightIssue,
} from './variants.js';

const RETRY_DELAY_MS = 30_000;

/** Build the call params from a turn's OWN logged llmConfig. The thinking
 * setting rides in allParams on current logs and is preserved as-is. */
export function turnCallParams(turn: SavedTurn, modelOverride?: string): CallParams {
  const config = turn.data.llmConfig;
  if (config?.model === undefined) {
    throw new UsageError(`turn ${turn.requestId} has no llmConfig.model in its saved payload`);
  }
  const params: CallParams = {
    model: modelOverride ?? config.model,
    temperature: config.temperature,
    topP: config.topP,
    topK: config.topK,
    maxTokens: config.maxTokens,
  };
  if (config.allParams?.thinking !== undefined) {
    params.thinking = config.allParams.thinking;
  }
  return params;
}

export interface RunReplayOptions {
  samplePath: string;
  variantsPath?: string;
  model?: string;
  repeats?: number;
  interleave?: boolean;
  dryRun?: boolean;
  resume?: boolean;
  limit?: number;
  label?: string;
  apiKey?: string;
  client?: ReplayClient;
  sleepFn?: (ms: number) => Promise<void>;
  /** Base dir for the gitignored reports/ tree (defaults to cwd; tests inject
   * a temp dir instead of chdir, which vitest workers forbid). */
  outRoot?: string;
}

interface PlanEntry {
  turnIdx: number;
  turnId: string;
  arm: string;
  rep: number;
  messages: ReplayMessage[];
}

export function runDirFor(label: string, root: string = process.cwd()): string {
  if (!NAME_SAFE_PATTERN.test(label)) {
    throw new UsageError(
      `--label must match [A-Za-z0-9][A-Za-z0-9._-]* so the run dir stays under reports/, got: ${label}`
    );
  }
  return resolve(root, join('reports', 'prompt-replay', `run-${label}`));
}

function loadJson<T>(path: string, what: string): T {
  if (!existsSync(path)) {
    throw new UsageError(`${what} file not found: ${path}`);
  }
  return JSON.parse(readFileSync(path, 'utf-8')) as T;
}

function raisePreflight(issues: PreflightIssue[]): never {
  for (const issue of issues) {
    console.error(
      `PREFLIGHT FAIL turn#${issue.turnIdx} (${issue.turnId}) variant "${issue.variantName}": ${issue.message}`
    );
  }
  throw new UsageError(
    `${issues.length} (turn × variant) edit target(s) missing — nothing replayed, no spend: ` +
      issues.map(issue => issue.message).join(' | ') +
      '. Fix the variants file or pick a sample whose turns carry the targets.'
  );
}

export function estimateMessages(messages: ReplayMessage[]): number {
  const chars = messages.reduce((sum, m) => sum + m.content.length, 0);
  return Math.ceil(chars / 4);
}

export function turnEstimate(turn: SavedTurn, messages: ReplayMessage[]): number {
  const logged = turn.data.assembledPrompt?.totalTokenEstimate;
  return typeof logged === 'number' ? logged : estimateMessages(messages);
}

export function buildPlan(
  turns: SavedTurn[],
  variants: VariantsFile['variants'],
  repeats: number
): PlanEntry[] {
  const byTurn: PlanEntry[][] = [];
  for (const [turnIdx, turn] of turns.entries()) {
    const base = baseMessagesForTurn(turn);
    const arms: PlanEntry[] = [];
    for (const rep of [...Array(repeats).keys()]) {
      arms.push({ turnIdx, turnId: turn.requestId, arm: 'base', rep, messages: base });
      arms.push({ turnIdx, turnId: turn.requestId, arm: 'base2', rep, messages: base });
      for (const variant of variants) {
        arms.push({
          turnIdx,
          turnId: turn.requestId,
          arm: `variant:${variant.name}`,
          rep,
          messages: applyVariantToTurn(turn, variant),
        });
      }
    }
    byTurn.push(arms);
  }
  return byTurn.flat();
}

/** Interleave ordering: (rep, turn) outermost and the arms inside, so serving
 * drift over the run hits every arm alike. */
export function interleavePlan(plan: PlanEntry[], repeats: number): PlanEntry[] {
  const maxRep = Math.max(...plan.map(e => e.rep));
  const out: PlanEntry[] = [];
  for (const rep of [...Array(Math.max(maxRep + 1, repeats)).keys()]) {
    for (const entry of plan) {
      if (entry.rep === rep) out.push(entry);
    }
  }
  return out;
}

function completedKeys(runDir: string, arm: string): Set<string> {
  const rows = readJsonlRows<RunRow>(join(runDir, armFileName(arm)));
  // Only ok:true rows count toward completed keys, so a FAILED cell re-runs on
  // resume. Score picks the re-run up the same way: loadArmRows filters non-ok
  // rows and its Map is built last-wins per pair key, so the later success row
  // replaces the failed one at score time.
  return new Set(rows.filter(row => row.ok).map(row => row.key));
}

function armFileName(arm: string): string {
  // Backstop for the preflight name validation: the arm file name derives from
  // the variant name, and a name that escaped the charset could escape the
  // run dir or collide on resume.
  if (arm.startsWith('variant:')) {
    assertValidVariantName(arm.slice('variant:'.length));
  }
  return `${arm.replace(/[:]/g, '__')}.jsonl`;
}

export async function runReplay(options: RunReplayOptions): Promise<void> {
  const repeats = options.repeats ?? 1;
  const label = options.label ?? new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const runDir = runDirFor(label, options.outRoot);
  const sample = loadJson<SampleFile>(options.samplePath, 'sample');
  const variants =
    options.variantsPath === undefined
      ? []
      : loadJson<VariantsFile>(options.variantsPath, 'variants').variants;
  const turns = options.limit === undefined ? sample.turns : sample.turns.slice(0, options.limit);

  if (options.dryRun) {
    printDryRun(turns, variants, repeats);
    return;
  }
  const issues = preflightVariants(turns, variants);
  if (issues.length > 0) {
    raisePreflight(issues);
  }

  mkdirSync(runDir, { recursive: true, mode: 0o700 });

  const arms = armNames(variants);
  const haves = new Map(arms.map(arm => [arm, completedKeys(runDir, arm)]));
  // The row guard and the resume match BOTH run before the manifest is
  // rewritten — an aborted re-run must leave the original manifest untouched.
  assertNoRowsWithoutResume(runDir, arms, haves, options.resume);
  if (options.resume === true) {
    assertResumeMatchesManifest(runDir, options, repeats);
  }
  writeManifest(runDir, options, label, variants, repeats);

  const client = options.client ?? createZaiClient(resolveApiKey(options.apiKey));
  const sleepFn =
    options.sleepFn ??
    (async (ms: number) => {
      await new Promise(done => setTimeout(done, ms));
    });
  const plan =
    options.interleave === true
      ? interleavePlan(buildPlan(turns, variants, repeats), repeats)
      : buildPlan(turns, variants, repeats);
  const done = await executePlan({
    plan,
    turns,
    runDir,
    haves,
    client,
    sleepFn,
    modelOverride: options.model,
  });
  console.log(`run: ${done.length} calls this invocation → ${runDir}`);
}

function assertNoRowsWithoutResume(
  runDir: string,
  arms: string[],
  haves: Map<string, Set<string>>,
  resume: boolean | undefined
): void {
  for (const arm of arms) {
    const existing = haves.get(arm) ?? new Set<string>();
    if (existing.size > 0 && resume !== true) {
      throw new UsageError(
        `run dir ${runDir} already holds ${existing.size} row(s) for arm "${arm}" — ` +
          'pass --resume to continue it, or a new --label.'
      );
    }
  }
}

interface ReplayManifest {
  label: string;
  samplePath: string;
  variantsPath: string | null;
  modelOverride: string | null;
  repeats: number;
  limit: number | null;
}

/** `--resume` must continue the run it names: the manifest records the inputs
 * the run started with, and a re-invocation whose RESOLVED sample, variants,
 * model, repeats or limit differ is refused — mismatched arms would append
 * rows a later score can't pair. */
function assertResumeMatchesManifest(
  runDir: string,
  options: RunReplayOptions,
  repeats: number
): void {
  const file = join(runDir, 'manifest.json');
  if (!existsSync(file)) {
    throw new UsageError(
      `--resume: no manifest.json in ${runDir} — a resume needs the run dir it continues.`
    );
  }
  const manifest = JSON.parse(readFileSync(file, 'utf-8')) as ReplayManifest;
  const expected = {
    samplePath: resolve(options.samplePath),
    variantsPath: options.variantsPath === undefined ? null : resolve(options.variantsPath),
    modelOverride: options.model ?? null,
    repeats,
    limit: options.limit ?? null,
  };
  const mismatches: string[] = [];
  if (manifest.samplePath !== expected.samplePath) {
    mismatches.push(`--sample (${manifest.samplePath} vs ${expected.samplePath})`);
  }
  if (manifest.variantsPath !== expected.variantsPath) {
    mismatches.push(
      `--variants (${String(manifest.variantsPath)} vs ${String(expected.variantsPath)})`
    );
  }
  if (manifest.modelOverride !== expected.modelOverride) {
    mismatches.push(
      `--model (${String(manifest.modelOverride)} vs ${String(expected.modelOverride)})`
    );
  }
  if (manifest.repeats !== expected.repeats) {
    mismatches.push(`--repeats (${String(manifest.repeats)} vs ${String(expected.repeats)})`);
  }
  if (manifest.limit !== expected.limit) {
    mismatches.push(`--limit (${String(manifest.limit)} vs ${String(expected.limit)})`);
  }
  if (mismatches.length > 0) {
    throw new UsageError(
      `--resume refused — the run dir was started with different inputs: ${mismatches.join('; ')}. ` +
        'Re-run with the original flags or a new --label.'
    );
  }
}

interface ExecContext {
  plan: PlanEntry[];
  turns: SavedTurn[];
  runDir: string;
  haves: Map<string, Set<string>>;
  client: ReplayClient;
  sleepFn: (ms: number) => Promise<void>;
  modelOverride?: string;
}

/** Execute the sequential plan, one retry per failed call after RETRY_DELAY_MS.
 * Every executed key is appended to its arm's JSONL before the next call, so a
 * killed run resumes from disk. */
async function executePlan(ctx: ExecContext): Promise<string[]> {
  const done: string[] = [];
  for (const entry of ctx.plan) {
    const key = `${entry.turnIdx}:${entry.arm}:${entry.rep}`;
    if ((ctx.haves.get(entry.arm) ?? new Set<string>()).has(key)) {
      continue;
    }
    const turn = ctx.turns[entry.turnIdx];
    let result = await ctx.client.call(turnCallParams(turn, ctx.modelOverride), entry.messages);
    if (!result.ok) {
      console.log(
        `${entry.arm} turn#${entry.turnIdx} failed (${result.status ?? ''} ${result.error ?? result.finish ?? ''}), retry in 30s`
      );
      await ctx.sleepFn(RETRY_DELAY_MS);
      result = await ctx.client.call(turnCallParams(turn, ctx.modelOverride), entry.messages);
    }
    appendRow(ctx.runDir, entry.arm, {
      key,
      turnIdx: entry.turnIdx,
      turnId: entry.turnId,
      arm: entry.arm,
      rep: entry.rep,
      ...result,
    });
    done.push(key);
    const usage = result.usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
    console.log(
      `${entry.arm} turn#${entry.turnIdx} ${result.ok ? 'ok' : 'MISSING'} ${result.ms ?? '-'}ms ` +
        `tok=${fmtNum(usage?.prompt_tokens)}/${fmtNum(usage?.completion_tokens)}`
    );
  }
  return done;
}

function fmtNum(value: unknown): string {
  return typeof value === 'number' ? String(value) : '-';
}

function armNames(variants: VariantsFile['variants']): string[] {
  return ['base', 'base2', ...variants.map(v => `variant:${v.name}`)];
}

function appendRow(runDir: string, arm: string, row: RunRow): void {
  const file = join(runDir, armFileName(arm));
  appendFileSync(file, `${JSON.stringify(row)}\n`);
  chmodSync(file, 0o600);
}

function writeManifest(
  runDir: string,
  options: RunReplayOptions,
  label: string,
  variants: VariantsFile['variants'],
  repeats: number
): void {
  const manifest = {
    label,
    samplePath: resolve(options.samplePath),
    variantsPath: options.variantsPath === undefined ? null : resolve(options.variantsPath),
    modelOverride: options.model ?? null,
    repeats,
    limit: options.limit ?? null,
    interleave: options.interleave === true,
    arms: armNames(variants),
    startedAt: new Date().toISOString(),
  };
  const file = join(runDir, 'manifest.json');
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function printDryRun(
  turns: SavedTurn[],
  variants: VariantsFile['variants'],
  repeats: number
): void {
  const perArm = new Map<string, number>();
  for (const arm of ['base', 'base2']) {
    perArm.set(
      arm,
      turns.reduce((sum, turn) => sum + turnEstimate(turn, baseMessagesForTurn(turn)) * repeats, 0)
    );
  }
  for (const variant of variants) {
    perArm.set(
      `variant:${variant.name}`,
      // Variant arms estimate from the EDITED messages: the logged
      // totalTokenEstimate describes the base prompt, and a length-changing
      // variant shifts the variant arm's real cost. Only the base arms fall
      // back to the logged value.
      turns.reduce(
        (sum, turn) => sum + estimateMessages(applyVariantToTurn(turn, variant)) * repeats,
        0
      )
    );
  }
  const arms = armNames(variants);
  const totalCalls = turns.length * (2 + variants.length) * repeats;
  console.log(
    `DRY RUN — zero model calls. turns=${turns.length} arms=${arms.length} repeats=${repeats}`
  );
  console.log(`total calls: ${totalCalls}`);
  for (const [arm, tokens] of perArm) {
    console.log(`arm ${arm}: ${turns.length * repeats} calls, token estimate ≈ ${tokens}`);
  }
}
