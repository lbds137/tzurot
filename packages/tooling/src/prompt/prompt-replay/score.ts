/**
 * `prompt:replay score` — score a run dir produced by `prompt:replay run`:
 *
 * (a) pattern counts via `--patterns` (a JSON array of `{name, regex}`, each
 *     matched case-insensitively per reply; counts per arm and per turn);
 * (b) the base-vs-base noise floor: the diff between the two mandatory base
 *     arms' pattern counts and reply lengths;
 * (c) the blind order-swapped judge — lives in `judge.ts` (a headless
 *     `claude` subprocess) and runs when `--judge-question` is passed;
 *     `--judge-base-floor` additionally judges base-vs-base so the judge's
 *     own disagreement rate bounds the verdicts.
 *
 * Reply text and message content NEVER reach the console — counts and
 * verdicts only. Everything lands in the run dir (gitignored, mode 0600).
 */

import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { UsageError } from '../../utils/errors.js';
import { judgeSummaries, type JudgeSummary, type JudgeFn } from './judge.js';
import { readJsonlRows } from './jsonl.js';
import type { RunRow, SampleFile } from './types.js';

export interface PatternDef {
  name: string;
  regex: string;
}

export interface ScoreRunOptions {
  label: string;
  patternsPath?: string;
  judgeQuestion?: string;
  judgeModel?: string;
  judgeBaseFloor?: boolean;
  seed?: number;
  judgeFn?: JudgeFn;
  /** Sample path — needed only when judging (the prompt needs the turn's
   * saved card + conversation end). */
  samplePath?: string;
  /** Base dir for the gitignored reports/ tree (defaults to cwd; tests
   * inject a temp dir instead of chdir, which vitest workers forbid). */
  outRoot?: string;
}

export function scoreRunDir(label: string, root: string = process.cwd()): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) {
    throw new UsageError(`--label must match [A-Za-z0-9][A-Za-z0-9._-]*, got: ${label}`);
  }
  return resolve(root, join('reports', 'prompt-replay', `run-${label}`));
}

function loadArmRows(runDir: string, arm: string): Map<string, RunRow> {
  const rows = readJsonlRows<RunRow>(join(runDir, `${arm.replace(/[:]/g, '__')}.jsonl`));
  // Non-ok rows are ignored, and the Map is built last-wins per pair key — so
  // when a resumed run re-runs a failed cell and appends a success row for the
  // same key, the success row is what scores.
  return new Map(
    rows.filter(row => row.ok && typeof row.content === 'string').map(row => [pairKeyOf(row), row])
  );
}

/** Cross-arm comparisons match on `<turnIdx>:<rep>` — the run rows' own key
 * embeds the arm, so matching on it would never pair base with a variant. */
export function pairKeyOf(row: RunRow): string {
  return `${row.turnIdx}:${row.rep}`;
}

export function compilePatterns(patterns: PatternDef[]): { name: string; re: RegExp }[] {
  return patterns.map(pattern => {
    try {
      // 'g' is required by matchAll (all occurrences per reply count);
      // 'i' is the spec's case-insensitive matching.
      return { name: pattern.name, re: new RegExp(pattern.regex, 'gi') };
    } catch (error) {
      throw new UsageError(
        `pattern "${pattern.name}" is not a valid regex: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  });
}

export function countMatches(re: RegExp, text: string): number {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const global = re.global ? re : new RegExp(re.source, flags);
  return [...text.matchAll(global)].length;
}

export interface PatternCounts {
  /** arm → pattern name → total count across that arm's rows. */
  perArm: Record<string, Record<string, number>>;
  /** `<turnIdx>:<rep>` → arm → pattern name → count. */
  perTurn: Record<string, Record<string, Record<string, number>>>;
}

/** (a) pattern counts per arm × pattern and per turn × arm × pattern
 * (keyed `<turnIdx>:<rep>`). */
export function patternCounts(
  rowsByArm: Map<string, Map<string, RunRow>>,
  compiled: { name: string; re: RegExp }[]
): PatternCounts {
  const perArm: Record<string, Record<string, number>> = {};
  const perTurn: Record<string, Record<string, Record<string, number>>> = {};
  for (const [arm, rows] of rowsByArm) {
    perArm[arm] = {};
    for (const [key, row] of rows) {
      perTurn[key] = perTurn[key] ?? {};
      perTurn[key][arm] = perTurn[key][arm] ?? {};
      for (const { name, re } of compiled) {
        const n = countMatches(re, row.content ?? '');
        perTurn[key][arm][name] = (perTurn[key][arm][name] ?? 0) + n;
        perArm[arm][name] = (perArm[arm][name] ?? 0) + n;
      }
    }
  }
  return { perArm, perTurn };
}

export interface NoiseFloor {
  pairs: number;
  lengthDiff: { mean: number; max: number };
  patternDiff: Record<string, { mean: number; max: number }>;
}

function summarize(values: number[]): { mean: number; max: number } {
  return {
    mean: values.length === 0 ? 0 : values.reduce((s, v) => s + v, 0) / values.length,
    max: values.length === 0 ? 0 : Math.max(...values),
  };
}

/** (b) base-vs-base noise floor: reply-length and pattern-count diffs over
 * keys present in BOTH base arms. Two identical arms — any diff is noise. */
export function computeNoiseFloor(
  base: Map<string, RunRow>,
  base2: Map<string, RunRow>,
  compiled: { name: string; re: RegExp }[]
): NoiseFloor {
  const keys = [...base.keys()].filter(k => base2.has(k));
  const lens: number[] = [];
  const patternDiffs: Record<string, number[]> = {};
  for (const key of keys) {
    const a = base.get(key);
    const b = base2.get(key);
    if (a === undefined || b === undefined) continue;
    lens.push(Math.abs((a.content ?? '').length - (b.content ?? '').length));
    for (const { name, re } of compiled) {
      const diff = Math.abs(countMatches(re, a.content ?? '') - countMatches(re, b.content ?? ''));
      patternDiffs[name] = patternDiffs[name] ?? [];
      patternDiffs[name].push(diff);
    }
  }
  const patternDiff: Record<string, { mean: number; max: number }> = {};
  for (const [name, values] of Object.entries(patternDiffs)) {
    patternDiff[name] = summarize(values);
  }
  return { pairs: keys.length, lengthDiff: summarize(lens), patternDiff };
}

function listVariantArms(runDir: string): string[] {
  return readdirSyncSafe(runDir)
    .filter(name => name.startsWith('variant__') && name.endsWith('.jsonl'))
    .map(name => `variant:${name.slice('variant__'.length, -'.jsonl'.length)}`);
}

function readdirSyncSafe(runDir: string): string[] {
  try {
    return readdirSync(runDir);
  } catch {
    return [];
  }
}

function loadJson<T>(path: string, what: string): T {
  if (!existsSync(path)) {
    throw new UsageError(`${what} file not found: ${path}`);
  }
  return JSON.parse(readFileSync(path, 'utf-8')) as T;
}

/** Judging needs the turns' saved card + conversation end. Default to the
 * newest `sample-*.json` in reports/prompt-replay (date-stamped names sort). */
function resolveSamplePath(samplePath: string | undefined, root: string | undefined): string {
  if (samplePath !== undefined) return samplePath;
  const dir = resolve(root ?? process.cwd(), join('reports', 'prompt-replay'));
  const candidates = readdirSyncSafe(dir)
    .filter(name => name.startsWith('sample-') && name.endsWith('.json'))
    .sort();
  const newest = candidates.at(-1);
  if (candidates.length === 0 || newest === undefined) {
    throw new UsageError(
      `no sample-*.json under ${dir} — pass --sample <file> (the judge needs the saved card + conversation end).`
    );
  }
  return join(dir, newest);
}

export interface ScoreSummary {
  patterns: PatternCounts | null;
  floor: NoiseFloor | null;
  judge: JudgeSummary | null;
  judgeBaseFloor: JudgeSummary | null;
}

export async function scoreRun(options: ScoreRunOptions): Promise<ScoreSummary> {
  const runDir = scoreRunDir(options.label, options.outRoot);
  if (!existsSync(runDir)) {
    throw new UsageError(`run dir not found: ${runDir} (check --label)`);
  }

  const arms = ['base', 'base2', ...listVariantArms(runDir)];
  const rowsByArm = new Map<string, Map<string, RunRow>>(
    arms.map(arm => [arm, loadArmRows(runDir, arm)])
  );

  const compiled =
    options.patternsPath === undefined
      ? []
      : compilePatterns(loadJson<PatternDef[]>(options.patternsPath, 'patterns'));
  const patterns = compiled.length === 0 ? null : patternCounts(rowsByArm, compiled);
  const floor =
    compiled.length === 0
      ? null
      : computeNoiseFloor(
          rowsByArm.get('base') ?? new Map<string, RunRow>(),
          rowsByArm.get('base2') ?? new Map<string, RunRow>(),
          compiled
        );

  let judge: JudgeSummary | null = null;
  let judgeBaseFloor: JudgeSummary | null = null;
  if (options.judgeQuestion !== undefined) {
    const sample = loadJson<SampleFile>(
      resolveSamplePath(options.samplePath, options.outRoot),
      'sample'
    );
    ({ judge, judgeBaseFloor } = judgeSummaries({
      runDir,
      arms,
      rowsByArm,
      sample,
      judgeQuestion: options.judgeQuestion,
      judgeModel: options.judgeModel,
      judgeBaseFloor: options.judgeBaseFloor,
      seed: options.seed,
      judgeFn: options.judgeFn,
    }));
  }

  const summary: ScoreSummary = { patterns, floor, judge, judgeBaseFloor };
  const scoreFile = join(runDir, 'score.json');
  writeFileSync(scoreFile, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  chmodSync(scoreFile, 0o600);
  printSummary(summary);
  console.log(`score → ${scoreFile}`);
  return summary;
}

function printSummary(summary: ScoreSummary): void {
  if (summary.patterns !== null) {
    printPatternSummary(summary.patterns);
  }
  if (summary.floor !== null) {
    console.log(
      `noise floor (base vs base2): pairs=${summary.floor.pairs} ` +
        `lenDiff mean=${summary.floor.lengthDiff.mean.toFixed(1)} max=${summary.floor.lengthDiff.max}`
    );
    for (const [name, diff] of Object.entries(summary.floor.patternDiff)) {
      console.log(`  pattern "${name}": mean=${diff.mean.toFixed(2)} max=${diff.max}`);
    }
  }
  if (summary.judge !== null) {
    console.log(
      `judge verdicts: wins=${JSON.stringify(summary.judge.wins)} ties=${summary.judge.ties} errors=${summary.judge.errors}`
    );
  }
  if (summary.judgeBaseFloor !== null) {
    console.log(
      `judge base floor (base vs base2): wins=${JSON.stringify(summary.judgeBaseFloor.wins)} ` +
        `ties=${summary.judgeBaseFloor.ties} errors=${summary.judgeBaseFloor.errors}`
    );
  }
}

function printPatternSummary(patterns: PatternCounts): void {
  console.log('pattern counts per arm × pattern:');
  for (const [arm, counts] of Object.entries(patterns.perArm)) {
    const parts = Object.entries(counts).map(([name, n]) => `${name}=${n}`);
    console.log(`  ${arm}: ${parts.length > 0 ? parts.join(' ') : '(no patterns matched)'}`);
  }
  const diffLines = variantDiffLines(patterns);
  if (diffLines.length > 0) {
    console.log('base vs variant per-pattern diff (variant − base), beside the noise floor:');
    for (const line of diffLines) {
      console.log(`  ${line}`);
    }
  }
}

/** Per-pattern delta of each variant arm against base — counts only, never
 * message content. */
function variantDiffLines(patterns: PatternCounts): string[] {
  const lines: string[] = [];
  const baseCounts = patterns.perArm.base ?? {};
  for (const [arm, counts] of Object.entries(patterns.perArm)) {
    if (!arm.startsWith('variant:')) continue;
    for (const [name, variantCount] of Object.entries(counts)) {
      const baseCount = baseCounts[name] ?? 0;
      lines.push(
        `${arm} "${name}": ${variantCount - baseCount} (base ${baseCount} → variant ${variantCount})`
      );
    }
  }
  return lines;
}
