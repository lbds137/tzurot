/**
 * JSON-report reading and console formatting helpers for the diff-scoped
 * mutation gate (`ops test:mutation-scoped`, see mutation-scoped.ts for the
 * runner).
 *
 * Pure report parsing (report text → per-package mutant counts and failure
 * locations) plus stdout/stderr presentation helpers.
 * A not-covered (NoCoverage) mutant fails the gate just like a survivor: if
 * no test even executes the mutated line, the killing assertion cannot exist.
 */

import type { PackagePlan } from './mutation-scoped-diff.js';

export type PackageErrorLabel = 'Stryker failed' | 'scoped check failed';

/** Per-package Stryker outcome. */
export interface PackageResult extends MutationSummary {
  plan: PackagePlan;
  seconds: number;
  error?: string;
  errorLabel?: PackageErrorLabel;
  zeroMutantsWarning?: boolean;
  stdoutTail?: string;
}

/** Mutant tally for one package (or the whole run). */
export interface MutationSummary {
  generated: number;
  killed: number;
  survived: number;
  /** NoCoverage mutants — no test executes the mutated line; gated like a survivor. */
  noCoverage: number;
  /** Timeout/RuntimeError/CompileError mutants — reported, not gated on. */
  other: number;
  /** Ignored mutants excluded from `generated` (e.g. logger calls, disable directives). */
  ignored: number;
  /** Absent when Stryker reported no location for the mutant — no fake 0 is printed. */
  survivors: { file: string; line?: number }[];
  /** Where the NoCoverage mutants sit, printed beside the survivors on failure. */
  uncovered: { file: string; line?: number }[];
}

interface ReportMutant {
  status?: string;
  location?: { start?: { line?: number } };
}

interface JsonReport {
  files?: Record<string, { mutants?: ReportMutant[] }>;
}

/** Read a mutation.json report (the authoritative per-package summary). */
export function summarizeReport(reportJson: string, packageDir: string): MutationSummary {
  const report = JSON.parse(reportJson) as JsonReport;
  let generated = 0;
  let killed = 0;
  let survived = 0;
  let noCoverage = 0;
  let other = 0;
  let ignored = 0;
  const survivors: { file: string; line?: number }[] = [];
  const uncovered: { file: string; line?: number }[] = [];
  for (const [fileKey, entry] of Object.entries(report.files ?? {})) {
    // ASSUMPTION: Stryker writes the `files` keys relative to the cwd it ran in —
    // the package dir, since the scoped run execs inside the package — so prefixing
    // packageDir reconstructs the repo-root path.
    for (const mutant of entry.mutants ?? []) {
      const status = (mutant.status ?? '').toLowerCase();
      if (status === 'ignored') {
        ignored += 1;
        continue;
      }
      generated += 1;
      if (status === 'killed') {
        killed += 1;
      } else if (status === 'survived') {
        survived += 1;
        survivors.push({ file: `${packageDir}/${fileKey}`, line: mutant.location?.start?.line });
      } else if (status === 'nocoverage') {
        noCoverage += 1;
        uncovered.push({ file: `${packageDir}/${fileKey}`, line: mutant.location?.start?.line });
      } else {
        other += 1;
      }
    }
  }
  return { generated, killed, survived, noCoverage, other, ignored, survivors, uncovered };
}

/**
 * Fallback when the JSON report is absent: Stryker's clear-text "All files" row.
 * Returns null when the row is missing or a count cell is not a finite number
 * (beyond `n/a` and empty) — a rowless or unparseable output is a failed
 * Stryker run, never "zero mutants"; the runner maps null to a package error
 * (pinned by the rowless-stdout and garbled-cell tests).
 */
export function parseTextSummary(stdout: string): MutationSummary | null {
  const row = stdout.split('\n').find(line => line.trim().startsWith('All files'));
  if (row === undefined) {
    return null;
  }
  const cells = row.split('|').map(cell => cell.trim());
  const count = (index: number): number | null => {
    const value = cells[index];
    if (value === 'n/a' || value === '') {
      return 0;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  // Row layout: name | total score | covered score | killed | timeout | survived | no cov | errors
  // (the name column is first — the row has no leading pipe).
  const killed = count(3);
  const timeout = count(4);
  const survived = count(5);
  const noCoverage = count(6);
  const errors = count(7);
  if (
    killed === null ||
    timeout === null ||
    survived === null ||
    noCoverage === null ||
    errors === null
  ) {
    return null;
  }
  const other = timeout + errors;
  return {
    generated: killed + survived + other + noCoverage,
    killed,
    survived,
    noCoverage,
    other,
    ignored: 0,
    survivors: [],
    uncovered: [],
  };
}

/**
 * Extract the last `maxLines` non-trailing-empty lines from a thrown child
 * process error's `stdout` (string or Buffer), so Stryker failure reasons
 * survive in operator output.
 */
export function extractStdoutTail(error: unknown, maxLines = 40): string | undefined {
  if (typeof error !== 'object' || error === null || !('stdout' in error)) {
    return undefined;
  }
  const raw = (error as { stdout?: unknown }).stdout;
  const text = Buffer.isBuffer(raw)
    ? raw.toString('utf-8')
    : typeof raw === 'string'
      ? raw
      : undefined;
  if (text === undefined) {
    return undefined;
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    return undefined;
  }
  return lines.slice(-maxLines).join('\n');
}

export function printResult(result: PackageResult): void {
  if (result.error !== undefined) {
    const label = result.errorLabel ?? 'Stryker failed';
    console.log(
      `  ❌ ${result.plan.packageName}: ${label} after ${String(result.seconds)}s — ${result.error}`
    );
    if (result.stdoutTail !== undefined) {
      const tailLines = result.stdoutTail.split('\n');
      console.log(`  --- Stryker stdout (last ${String(tailLines.length)} line(s)) ---`);
      console.log(result.stdoutTail);
    }
    return;
  }
  const outcome =
    result.survived > 0 || result.noCoverage > 0
      ? '✗'
      : result.zeroMutantsWarning === true
        ? '⚠'
        : '✓';
  const uncoveredNote = result.noCoverage > 0 ? `, ${String(result.noCoverage)} not covered` : '';
  const otherNote = result.other > 0 ? `, ${String(result.other)} other (timeout/error)` : '';
  const ignoredNote =
    result.generated === 0 && result.ignored > 0 ? `, ${String(result.ignored)} ignored` : '';
  console.log(
    `  ${outcome} ${result.plan.packageName}: ${String(result.generated)} mutants — ` +
      `${String(result.killed)} killed, ${String(result.survived)} survived${uncoveredNote}${otherNote}${ignoredNote} (${String(result.seconds)}s)`
  );
  const at = (location: { file: string; line?: number }): string =>
    location.line === undefined ? location.file : `${location.file}:${String(location.line)}`;
  for (const survivor of result.survivors) {
    console.log(`    ⚠ survivor: ${at(survivor)} — add the killing assertion`);
  }
  for (const location of result.uncovered) {
    console.log(`    ⚠ not covered: ${at(location)} — no test executes this line`);
  }
  if (result.zeroMutantsWarning === true) {
    console.log(
      '    ⚠ 0 mutants generated for plan with non-comment ranges ' +
        '(possible -m path/range drift, or edits inside an existing type/interface declaration)'
    );
  }
}

export function printNoPlansOutcome(
  base: string,
  skippedPackages: boolean,
  dirtySources: string[]
): void {
  if (skippedPackages) {
    console.log(
      `⚠ test:mutation-scoped: changed files vs ${base} sit only in skipped packages, so nothing was checked — this is not a pass`
    );
    if (dirtySources.length > 0) {
      console.log(
        `⚠ working tree has staged or uncommitted edits in ${dirtySources.join(', ')} — committed ${base}...HEAD only was checked`
      );
    }
    return;
  }
  if (dirtySources.length > 0) {
    console.log(
      `⚠ test:mutation-scoped: no committed mutable diff lines vs ${base}, but working tree has staged or uncommitted edits in ${dirtySources.join(', ')} — committed ${base}...HEAD only was checked`
    );
    return;
  }
  console.log(`✓ No mutable diff lines vs ${base} — nothing to run`);
}

export function printDryRunPlans(plans: PackagePlan[], scopedConfigName: string): void {
  for (const plan of plans) {
    console.log(
      `[dry-run] ${plan.packageName}: ${String(plan.files.length)} file(s), ${String(plan.rangeCount)} range(s)`
    );
    console.log(
      `  pnpm --filter ${plan.packageName} exec stryker run ${scopedConfigName} -m '${plan.mutateArg}' --allowEmpty`
    );
  }
}

export function printRunOutcome(totals: {
  anyError: boolean;
  anySurvived: boolean;
  anyUncovered: boolean;
  anyZeroMutantsWarning: boolean;
  killedTotal: number;
  otherTotal: number;
}): boolean {
  if (totals.anyError) {
    console.error('✗ test:mutation-scoped: at least one Stryker run failed');
    return false;
  }
  if (totals.anySurvived) {
    console.log(
      '✗ test:mutation-scoped: a survivor is a signal to inspect, not automatically a defect — ' +
        'log-call mutants are ignored by the ignorer plugin, but other benign survivors exist'
    );
    return false;
  }
  if (totals.anyUncovered) {
    console.log(
      '✗ test:mutation-scoped: not-covered mutants mean no test even executes those lines — ' +
        'the killing assertion cannot exist until a test reaches the code'
    );
    return false;
  }
  if (totals.anyZeroMutantsWarning) {
    const otherSuffix =
      totals.otherTotal === 0 ? '' : `, ${String(totals.otherTotal)} other (no gate)`;
    console.log(
      `⚠ test:mutation-scoped: ${String(totals.killedTotal)} killed${otherSuffix} ` +
        '(warning: 0 mutants generated on a plan with non-comment ranges — inspect for path/range drift)'
    );
    return true;
  }
  if (totals.otherTotal === 0) {
    console.log(
      `✓ test:mutation-scoped: all ${String(totals.killedTotal)} diff-scoped mutant(s) killed`
    );
  } else {
    // anyUncovered already returned above, so there is no not-covered count to
    // print here — it would always be 0.
    console.log(
      `✓ test:mutation-scoped: ${String(totals.killedTotal)} killed, ${String(totals.otherTotal)} other (no gate)`
    );
  }
  return true;
}
