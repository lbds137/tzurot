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
import { turnSliceHash } from './manifest.js';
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

/** Per-pair diff summary — the floor's {mean, max} shape over |diff|, plus the
 * signed mean/maxSigned so a variant arm's direction is visible beside it. */
export interface DiffStats {
  /** mean of the SIGNED per-pair diffs (first arm − second arm). */
  mean: number;
  /** The largest SIGNED diff — the least-negative value when every pair
   * shrank, NOT a magnitude; `maxAbs` is the magnitude counterpart. */
  maxSigned: number;
  /** mean/max of |diff| — commensurable with the noise floor beside it. */
  meanAbs: number;
  maxAbs: number;
}

export interface ArmDiff {
  pairs: number;
  lengthDiff: DiffStats;
  patternDiff: Record<string, DiffStats>;
}

function summarize(values: number[]): { mean: number; max: number } {
  return {
    mean: values.length === 0 ? 0 : values.reduce((s, v) => s + v, 0) / values.length,
    max: values.length === 0 ? 0 : Math.max(...values),
  };
}

function diffStats(values: number[]): DiffStats {
  // Not two spreads: both summarizes carry {mean, max}, so the second would
  // overwrite the first — the abs values get their own keys.
  const signed = summarize(values);
  const abs = summarize(values.map(v => Math.abs(v)));
  return { mean: signed.mean, maxSigned: signed.max, meanAbs: abs.mean, maxAbs: abs.max };
}

/** Shared per-pair diff core: over keys present in BOTH arms, the SIGNED
 * reply-length and pattern-count diffs (a − b) per pattern. The noise floor
 * summarizes |diff|; the variant-vs-base comparison summarizes signed + abs. */
interface PairDiffs {
  keys: number;
  lens: number[];
  patternDiffs: Record<string, number[]>;
}

function perPairDiffs(
  a: Map<string, RunRow>,
  b: Map<string, RunRow>,
  compiled: { name: string; re: RegExp }[]
): PairDiffs {
  const keys = [...a.keys()].filter(k => b.has(k));
  const lens: number[] = [];
  const patternDiffs: Record<string, number[]> = {};
  for (const key of keys) {
    const x = a.get(key);
    const y = b.get(key);
    if (x === undefined || y === undefined) continue;
    lens.push((x.content ?? '').length - (y.content ?? '').length);
    for (const { name, re } of compiled) {
      const diff = countMatches(re, x.content ?? '') - countMatches(re, y.content ?? '');
      patternDiffs[name] = patternDiffs[name] ?? [];
      patternDiffs[name].push(diff);
    }
  }
  return { keys: keys.length, lens, patternDiffs };
}

/** (b) base-vs-base noise floor: reply-length and pattern-count diffs over
 * keys present in BOTH base arms. Two identical arms — any diff is noise. */
export function computeNoiseFloor(
  base: Map<string, RunRow>,
  base2: Map<string, RunRow>,
  compiled: { name: string; re: RegExp }[]
): NoiseFloor {
  const diffs = perPairDiffs(base, base2, compiled);
  const patternDiff: Record<string, { mean: number; max: number }> = {};
  for (const [name, values] of Object.entries(diffs.patternDiffs)) {
    patternDiff[name] = summarize(values.map(v => Math.abs(v)));
  }
  return {
    pairs: diffs.keys,
    lengthDiff: summarize(diffs.lens.map(v => Math.abs(v))),
    patternDiff,
  };
}

/** The variant-vs-base comparison, per PAIR over SHARED keys with the same
 * {mean, max} shape as the noise floor — a signed per-pair total beside a
 * per-pair floor overstates the effect and is not commensurable with it. */
export function computeArmDiff(
  variant: Map<string, RunRow>,
  base: Map<string, RunRow>,
  compiled: { name: string; re: RegExp }[]
): ArmDiff {
  const diffs = perPairDiffs(variant, base, compiled);
  const patternDiff: Record<string, DiffStats> = {};
  for (const [name, values] of Object.entries(diffs.patternDiffs)) {
    patternDiff[name] = diffStats(values);
  }
  return { pairs: diffs.keys, lengthDiff: diffStats(diffs.lens), patternDiff };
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

/** The manifest fields score reads: the sample the run was STARTED with —
 * path AND the consumed-slice hash, so a same-day re-save that overwrote the
 * file cannot silently re-point judgments at the wrong turns' cards. */
interface RunManifestRef {
  samplePath?: string;
  sampleTurnsHash?: string;
  sampleTurnsCount?: number;
}

interface ResolvedSample {
  path: string;
  /** The manifest's recorded consumed-slice hash + count, present only when
   * the manifest supplied the path. Undefined without a manifest (the sample
   * came from `--sample` or the newest-file fallback — nothing to verify
   * against, the content check skips). */
  recordedHash?: string;
  recordedCount?: number;
}

/** Judging needs the turns' saved card + conversation end. Default to the
 * sample the run manifest recorded (`runDir/manifest.json` — a fresh `save`
 * after the run must NOT silently re-point judgments at the wrong turns'
 * cards); only a manifest-less run dir falls back to the newest
 * `sample-*.json` in reports/prompt-replay. An explicit `--sample` that
 * disagrees with the manifest is refused loudly. */
function resolveSamplePath(
  samplePath: string | undefined,
  runDir: string,
  root: string | undefined
): ResolvedSample {
  const manifestFile = join(runDir, 'manifest.json');
  let manifestSample: string | undefined;
  let recordedHash: string | undefined;
  let recordedCount: number | undefined;
  if (existsSync(manifestFile)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf-8')) as RunManifestRef;
      if (typeof manifest.samplePath === 'string') {
        manifestSample = manifest.samplePath;
        recordedHash = manifest.sampleTurnsHash;
        recordedCount = manifest.sampleTurnsCount;
      }
    } catch {
      // Unparsable manifest → treated as missing; the fallback applies.
    }
  }
  if (manifestSample !== undefined) {
    if (samplePath !== undefined && resolve(samplePath) !== resolve(manifestSample)) {
      throw new UsageError(
        `--sample ${samplePath} disagrees with the run manifest (the run judged ${manifestSample}) — ` +
          'a score must judge the sample the run replayed. Omit --sample or use the recorded file.'
      );
    }
    return { path: manifestSample, recordedHash, recordedCount };
  }
  if (samplePath !== undefined) return { path: samplePath };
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
  return { path: join(dir, newest) };
}

export interface ScoreSummary {
  patterns: PatternCounts | null;
  floor: NoiseFloor | null;
  /** Per variant arm: the per-pair comparison against base (null without
   * --patterns — the same gating as the counts and the floor). */
  variantDiffs: Record<string, ArmDiff> | null;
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
  const baseRows = rowsByArm.get('base') ?? new Map<string, RunRow>();
  const floor =
    compiled.length === 0
      ? null
      : computeNoiseFloor(baseRows, rowsByArm.get('base2') ?? new Map<string, RunRow>(), compiled);
  const variantDiffs: Record<string, ArmDiff> | null =
    compiled.length === 0
      ? null
      : Object.fromEntries(
          arms
            .filter(arm => arm.startsWith('variant:'))
            .map(arm => [
              arm,
              computeArmDiff(rowsByArm.get(arm) ?? new Map<string, RunRow>(), baseRows, compiled),
            ])
        );

  let judge: JudgeSummary | null = null;
  let judgeBaseFloor: JudgeSummary | null = null;
  if (options.judgeQuestion !== undefined) {
    const resolved = resolveSamplePath(options.samplePath, runDir, options.outRoot);
    const sample = loadJson<SampleFile>(resolved.path, 'sample');
    // The manifest pinned the sample's CONTENT as well as its path (save's
    // default output is `sample-<local date>.json`, so a second same-day save
    // overwrites the file a run consumed — the path check alone would judge
    // replies beside another turn's card, the same corruption the resume-side
    // sampleTurnsHash check refuses). A manifest that recorded no hash is
    // un-verifiable, not refused — fail-open exactly like resume's check.
    if (typeof resolved.recordedHash === 'string' && typeof resolved.recordedCount === 'number') {
      const current = turnSliceHash(sample.turns.slice(0, resolved.recordedCount));
      if (current !== resolved.recordedHash) {
        throw new UsageError(
          `--sample content changed since the run started (${resolved.path}) — ` +
            "the judge would read a different turn's card than the one the replies were written against."
        );
      }
    }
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

  const summary: ScoreSummary = { patterns, floor, variantDiffs, judge, judgeBaseFloor };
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
  if (summary.variantDiffs !== null && Object.keys(summary.variantDiffs).length > 0) {
    printVariantDiffs(summary.variantDiffs);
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
}

/** Per-pair variant-vs-base comparison — counts only, never message content.
 * The abs stats share the noise floor's {mean, max}-of-|diff| shape, so the
 * two print side by side and read against each other. */
function printVariantDiffs(variantDiffs: Record<string, ArmDiff>): void {
  console.log('variant vs base per-pair diff (variant − base; abs commensurable with the floor):');
  for (const [arm, diff] of Object.entries(variantDiffs)) {
    const len = diff.lengthDiff;
    console.log(
      `  ${arm} vs base: pairs=${diff.pairs} lenDiff signed mean=${len.mean.toFixed(1)} ` +
        `maxSigned=${len.maxSigned} abs mean=${len.meanAbs.toFixed(1)} max=${len.maxAbs}`
    );
    for (const [name, stats] of Object.entries(diff.patternDiff)) {
      console.log(
        `    pattern "${name}": signed mean=${stats.mean.toFixed(2)} maxSigned=${stats.maxSigned} ` +
          `abs mean=${stats.meanAbs.toFixed(2)} max=${stats.maxAbs}`
      );
    }
  }
}
