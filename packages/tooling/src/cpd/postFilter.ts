/**
 * Post-filter for jscpd output
 * ============================
 *
 * jscpd detects clones at the token-stream level and cannot distinguish
 * *standardized call sites of shared helpers* (good architecture) from
 * *copy-pasted business logic* (real debt). Both look identical at the
 * token level — a fragment like
 * `findGlobalConfigOrSendError(res, () => prisma.X.findUnique({...}), {...})`
 * repeated across consumers reads as duplication even though each
 * occurrence is a legitimate reference to a shared abstraction.
 *
 * This module classifies each clone fragment as either:
 * - **call-dominant** (helper call sites; not real duplication)
 * - **import-dominant** (import/re-export module-boundary statements —
 *   convention-imposed module overlap, not copied logic)
 * - **logic** (actual duplicated business logic; real debt)
 *
 * The filtered count excludes call-dominant and import-dominant fragments
 * and is the metric used by the CI ratchet. The raw jscpd count remains
 * informational.
 *
 * Why a line-pattern heuristic, not a full AST parser:
 *   jscpd fragments often start/end mid-expression (e.g. `}),\n }, opts);`)
 *   so even ts-morph's error-tolerant parser produces noisy descendant
 *   counts. Line-pattern matching is brittle in general but a good fit
 *   for THIS narrow question — "is this clone mostly call-shape lines or
 *   mostly logic-shape lines?" — because both call sites and control flow
 *   leave very distinct line signatures.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Shape of a single duplicate entry in jscpd's JSON output (subset we use). */
interface JscpdDuplicate {
  format: string;
  lines: number;
  fragment: string;
  firstFile: { name: string; start: number; end: number };
  secondFile: { name: string; start: number; end: number };
}

/** Shape of jscpd's full JSON output (subset we use). */
interface JscpdReport {
  statistics: {
    total: {
      clones: number;
      duplicatedLines: number;
      lines: number;
      percentage: number;
    };
    /** Per-format scan scope; `sources` is keyed by absolute file path.
     *  Read by `reportFreshness.ts`. */
    formats?: { typescript?: { sources?: Record<string, unknown> } };
  };
  duplicates: JscpdDuplicate[];
}

/** Classification of a single line within a fragment. */
type LineClass = 'call' | 'structural' | 'import' | 'noise';

/** Matches a line that begins with a function/method call expression.
 *  Covers: `foo()`, `foo.bar()`, `await foo()`, `!(await foo())`, etc. */
const CALL_PATTERN = /^\s*(?:!?\(?await\s+)?[\w$][\w$.]*\s*\(/;

/** Matches a module-boundary line: an `import` statement in any form (default,
 *  named, `import type`, side-effect `import './x.js'`) or a re-export
 *  (`export { … }`, `export * [as ns] from`, `export type { … }`).
 *  Declaration exports (`export const|function|class|interface|type X =`) are
 *  deliberately NOT matched — they are business-logic shape, not module wiring. */
const IMPORT_PATTERN = /^\s*(?:import\b|export\s+(?:type\s+\{|\*|\{))/;

/** Matches control-flow keywords anywhere in a line.
 *  These are unambiguous logic signals regardless of position. */
const CONTROL_FLOW_PATTERN =
  /\b(?:if|else|for|while|do|switch|case|return|throw|try|catch|finally|continue|break|new\s+\w)\b/;

/** Matches declaration keywords at line start (after whitespace).
 *  Position-anchored to avoid false positives like `{ type: 'USER' }` or
 *  `{ const: 'foo' }` (object-literal field names that happen to be
 *  reserved-ish words). */
const DECLARATION_PATTERN = /^\s*(?:const|let|var|function|class|interface|type|enum)\s+\w/;

/** Matches a line that's only punctuation/braces/closing tokens.
 *  These are continuation/formatting noise — neither call nor logic. */
const NOISE_PATTERN = /^[\s})(,;[\]]*$/;

/**
 * Classify a single trimmed line by its shape.
 * - `'structural'` if it contains control flow, declarations, or comparisons
 * - `'call'` if it begins with a call-expression pattern
 * - `'noise'` otherwise (continuation lines, object-literal field syntax,
 *   stray punctuation — anything we can't confidently classify)
 *
 * Order matters: import is checked before structural (an import line is
 * module wiring, never control flow), and structural is checked before call
 * because a line like `if (await maybeCall()) {` should classify as
 * structural (it's logic), not as a call site.
 */
export function classifyLine(line: string): LineClass {
  const trimmed = line.trim();
  if (NOISE_PATTERN.test(trimmed)) return 'noise';
  if (IMPORT_PATTERN.test(line)) return 'import';
  if (CONTROL_FLOW_PATTERN.test(trimmed)) return 'structural';
  if (DECLARATION_PATTERN.test(line)) return 'structural';
  if (CALL_PATTERN.test(trimmed)) return 'call';
  return 'noise';
}

/** Result of classifying a single clone fragment. */
export interface FragmentClassification {
  /** Total non-empty lines in the fragment. */
  totalLines: number;
  /** Lines classified as call-expression shape. */
  callLines: number;
  /** Lines classified as structural/business logic. */
  structuralLines: number;
  /** Lines classified as import/export module-boundary statements. */
  importLines: number;
  /** Lines classified as noise (continuation/punctuation). */
  noiseLines: number;
  /** Ratio of call-shape to call+structural lines (ignoring noise). */
  callRatio: number;
  /** Ratio of import-shape lines to ALL non-blank lines (noise included). */
  importRatio: number;
  /** Whether this fragment is considered "call-dominant" (≥ threshold). */
  isCallDominant: boolean;
  /** Whether this fragment is considered "import-dominant" (≥ threshold). */
  isImportDominant: boolean;
}

/** Matches a completed module specifier: `from '…'` / `from "…"`, or a
 *  side-effect `import '…'`. A statement-opening line carrying one is complete
 *  on that line. */
const IMPORT_COMPLETE_PATTERN = /\bfrom\s+['"][^'"]*['"]|^\s*import\s+['"]/;

/** True when a line opens an import/re-export statement it does not finish:
 *  it matches the import shape, has an unclosed `{`, and no module specifier. */
function opensMultiLineImport(line: string): boolean {
  return (
    IMPORT_PATTERN.test(line) &&
    !IMPORT_COMPLETE_PATTERN.test(line) &&
    line.includes('{') &&
    !line.includes('}')
  );
}

/**
 * Classify a clone fragment. A fragment is call-dominant when, among the
 * lines we can confidently classify, calls outnumber structural lines at
 * or above the threshold. A fragment is import-dominant when import/export
 * module-boundary lines dominate the same way — import-statement uniformity
 * is convention-imposed module overlap (two files importing the same set of
 * shared modules), not copied logic, so it is excluded for the same reason
 * call-shape uniformity is.
 *
 * The default threshold of 0.8 means a fragment with 4 call lines and 1
 * structural line counts as call-dominant (real but minor logic mixed in
 * with mostly helper-call shape). A fragment with 3 call lines and 2
 * structural lines does NOT — at 60% call ratio, the logic is significant
 * enough that the fragment represents real shared structure rather than
 * just helper-call uniformity. The same bar applies to the import ratio, but
 * its denominator is every non-blank line (noise included): a fragment of 13
 * import lines plus one `const` line is excluded, while imports followed by a
 * long literal or other non-import tail is kept. Lines inside a multi-line
 * import statement (from the opening line through the one carrying the
 * `from '…'` specifier or the closing brace) count as import lines, so a wrapped import block is
 * not diluted into noise.
 */
export function classifyFragment(fragment: string, threshold = 0.8): FragmentClassification {
  const lines = fragment.split('\n').filter(l => l.trim().length > 0);
  let callLines = 0;
  let structuralLines = 0;
  let importLines = 0;
  let noiseLines = 0;
  let insideImport = false;
  for (const line of lines) {
    if (insideImport) {
      importLines++;
      // The specifier list ends at its closing brace: a local `export { a, b };`
      // carries no `from`, and must not swallow the rest of the fragment.
      insideImport = !(IMPORT_COMPLETE_PATTERN.test(line) || line.includes('}'));
      continue;
    }
    const cls = classifyLine(line);
    if (cls === 'import') insideImport = opensMultiLineImport(line);
    if (cls === 'call') callLines++;
    else if (cls === 'structural') structuralLines++;
    else if (cls === 'import') importLines++;
    else noiseLines++;
  }
  const classifiable = callLines + structuralLines;
  const callRatio = classifiable > 0 ? callLines / classifiable : 0;
  const importRatio = lines.length > 0 ? importLines / lines.length : 0;
  return {
    totalLines: lines.length,
    callLines,
    structuralLines,
    importLines,
    noiseLines,
    callRatio,
    importRatio,
    isCallDominant: classifiable > 0 && callRatio >= threshold,
    isImportDominant: lines.length > 0 && importRatio >= threshold,
  };
}

/** Result of running the filter against a full jscpd report. */
export interface FilterResult {
  /** Raw count from jscpd output. */
  rawCount: number;
  /** Raw duplicated-lines from jscpd output. */
  rawLines: number;
  /** Filtered count: clones minus call-dominant and import-dominant fragments. */
  filteredCount: number;
  /** Filtered duplicated-lines: sum of lines from remaining fragments. */
  filteredLines: number;
  /** How many clones were excluded as call-dominant or import-dominant. */
  excludedCount: number;
  /** Breakdown of the file pairs producing the remaining (filtered) clones. */
  remainingByPair: { pair: string; clones: number; lines: number }[];
}

/**
 * Run the post-filter against a parsed jscpd report.
 *
 * @param threshold Ratio threshold for "call-dominant" and "import-dominant"
 *   classification (default 0.8 per GLM's recommendation). Lower → more
 *   inclusive (more clones filtered out); higher → stricter (only the most
 *   call/import-saturated fragments excluded).
 */
export function filterReport(report: JscpdReport, threshold = 0.8): FilterResult {
  const rawCount = report.statistics.total.clones;
  const rawLines = report.statistics.total.duplicatedLines;
  // Cache cwd once — `stripCwd` is called twice per duplicate, and
  // process.cwd() is a syscall on each invocation.
  const cwd = process.cwd();

  let filteredCount = 0;
  let filteredLines = 0;
  let excludedCount = 0;
  const pairAgg = new Map<string, { clones: number; lines: number }>();

  for (const dup of report.duplicates) {
    const { isCallDominant, isImportDominant } = classifyFragment(dup.fragment, threshold);
    if (isCallDominant || isImportDominant) {
      excludedCount++;
      continue;
    }
    filteredCount++;
    filteredLines += dup.lines;

    const a = stripCwd(dup.firstFile.name, cwd);
    const b = stripCwd(dup.secondFile.name, cwd);
    const key = [a, b].sort().join(' <-> ');
    const prev = pairAgg.get(key) ?? { clones: 0, lines: 0 };
    pairAgg.set(key, { clones: prev.clones + 1, lines: prev.lines + dup.lines });
  }

  const remainingByPair = [...pairAgg.entries()]
    .map(([pair, agg]) => ({ pair, ...agg }))
    .sort((a, b) => b.lines - a.lines);

  return { rawCount, rawLines, filteredCount, filteredLines, excludedCount, remainingByPair };
}

/** Strip the absolute prefix to keep output readable. */
function stripCwd(absPath: string, cwd: string): string {
  return absPath.startsWith(cwd) ? absPath.slice(cwd.length + 1) : absPath;
}

/** Conventional output path for jscpd's JSON report (configured in `.jscpd.json`).
 *  Single source of truth for the report location — CLI commands import this
 *  rather than redefining the string locally. */
export const JSCPD_REPORT_PATH = 'reports/jscpd/jscpd-report.json';

/**
 * Implementation version of the post-filter heuristic. Bumped when the
 * call-dominance classification logic changes (e.g., new exclusion rules,
 * different tokenizer, threshold-meaning change). Goes into the baseline
 * meta `configHash` so a heuristic change invalidates existing baselines
 * and forces an explicit refresh via `cpd:update-baseline`.
 *
 * History:
 * - v1 — initial heuristic (count call-expression-shape lines, compare ratio
 *   against threshold; see `classifyFragment` above).
 * - v2 — added import-dominance exclusion: `import`/re-export module-boundary
 *   lines classify as `'import'`, and a fragment whose import ratio meets the
 *   threshold is excluded alongside call-dominant fragments.
 * - v3 — import ratio is measured over all non-blank lines (noise included),
 *   and lines inside a multi-line import statement count as import lines, so a
 *   short import header on a long literal/data tail no longer reads as
 *   import-dominant.
 */
export const FILTER_IMPL_VERSION = 3;

/** Load jscpd report JSON from the given path. Defaults to JSCPD_REPORT_PATH.
 *
 *  Validates the report shape minimally so a schema drift in jscpd's output
 *  (e.g. a future renamed field) surfaces as a clear error rather than
 *  silently producing `NaN` propagation through the filter. Same defensive
 *  shape as `parseBaseline` in commands/cpd.ts. */
export function loadJscpdReport(reportPath: string = JSCPD_REPORT_PATH): JscpdReport {
  const full = resolve(process.cwd(), reportPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(full, 'utf-8'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`jscpd report at ${reportPath} is not valid JSON: ${message}`, { cause: err });
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`jscpd report at ${reportPath} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.duplicates)) {
    throw new Error(
      `jscpd report at ${reportPath} missing or invalid 'duplicates' array (jscpd schema drift?)`
    );
  }
  const statsRoot = obj.statistics as { total?: unknown } | undefined;
  const total = statsRoot?.total as Record<string, unknown> | undefined;
  if (total === undefined || typeof total.clones !== 'number') {
    throw new Error(
      `jscpd report at ${reportPath} missing 'statistics.total.clones' (jscpd schema drift?)`
    );
  }
  if (typeof total.duplicatedLines !== 'number') {
    throw new Error(
      `jscpd report at ${reportPath} missing 'statistics.total.duplicatedLines' (jscpd schema drift?)`
    );
  }
  return parsed as JscpdReport;
}
