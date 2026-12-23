/**
 * `pnpm ops health` — the dumb audit aggregator (Layer 5 of the
 * audit-enforcement architecture — `docs/reference/audit-enforcement.md`).
 *
 * Runs every summary-capable, statically-runnable audit tool as a real
 * `pnpm ops <tool> --summary` subprocess, parses the one JSONL summary line
 * each emits (the contract in `audits/summary.ts`), and prints a single
 * consolidated report. No orchestration, no conditional execution, no
 * file-hash cleverness — a for-loop a solo dev can debug half-asleep, by
 * design (council consensus: smart orchestration was premature optimization
 * at this tool count).
 *
 * A tool that exits non-zero but emits a well-formed `status: 'fail'` line
 * is a FINDING (the tool works; the codebase failed the audit). A tool that
 * emits no parseable summary line is BROKEN (the tool itself rotted) —
 * reported separately and loudly, because silent tool rot is the exact
 * failure mode this architecture exists to catch.
 *
 * Tool-list criteria (deliberately static — edit the const to change it):
 * summary-capable + runnable from a bare checkout (no DB, no prod creds, no
 * prior report artifact). Tools enforced per-PR anyway (e.g. mutation:check,
 * which also needs a Stryker report artifact) are excluded — the aggregator
 * exists for cadence coverage, not to re-run the per-PR gates.
 */

import { execFileSync } from 'node:child_process';
import chalk from 'chalk';
import { parseSummary, type AuditSummary } from './summary.js';
import { collectHealthExtras, formatHealthExtras, type SecurityCount } from './health-extras.js';
import { collectOpenAdvisories, formatAdvisoriesReport } from './advisories.js';
import { collectRepoSettings, formatRepoSettingsReport } from '../dev/check-repo-settings.js';
import { describeMeasuredRef, formatMeasuredRef } from './measured-ref.js';
import {
  buildHealthReportText,
  buildHealthSummary,
  writeHealthReportFiles,
} from './health-report-file.js';

/**
 * The public-log test, pure for testability: true when stdout is a public
 * destination (a CI step log or a report artifact). `GITHUB_ACTIONS` is
 * exact-match `'true'`; CI vendors disagree on the truthy literal, so any
 * non-empty `CI` value except the exact strings `'false'` and `'0'`
 * (case-sensitive) counts as a public log.
 */
export function resolvePublicLog(
  env: Partial<Pick<NodeJS.ProcessEnv, 'CI' | 'GITHUB_ACTIONS'>>
): boolean {
  return (
    env.GITHUB_ACTIONS === 'true' ||
    (env.CI !== undefined && env.CI !== '' && env.CI !== 'false' && env.CI !== '0')
  );
}

/**
 * The static tool roster. Add a tool when it gains `--summary` support AND
 * its bare (argument-less) run is meaningful as a recurring health signal.
 *
 * Deliberately absent (with follow-ups filed to tune their bare-run modes):
 * - `lint:complexity-report` — a repo-wide run OOMs the eslint child process,
 *   which leaves empty stdout and surfaces as a JSON parse error rather than
 *   as a memory failure. It also scans the deliberately-broken audit-canary
 *   fixture. Both need closing before it can gate weekly.
 *
 * A perma-red row is alert-fatigue poison — the weekly report only earns
 * trust if red means "act now."
 *
 * Pruned (hard-gated per-PR on every path they read), so the weekly row can
 * never be first to red: `guard:audit-tool-docs`, `guard:claude-content-refs`,
 * `db:check-safety`. Each is a hard gate in ci.yml's lint job AND
 * `pnpm quality`, and none reads the card store, planning/ or CURRENT.md, the only
 * paths a develop push skips CI for (ci.yml `board_only`). They stayed green
 * in every retained weekly log that ran them.
 *
 * Kept, deliberately: `guard:proposal-links` reads planning/, the card store docs and
 * CURRENT.md, which board-only pushes change without CI. Do not prune it on
 * the same reasoning.
 */
export const HEALTH_TOOLS = [
  'guard:proposal-links',
  'guard:boundaries',
  'guard:openrouter-routing',
  'commands:audit',
  'dev:stale-debug',
] as const;

export interface ToolHealth {
  tool: string;
  /** Parsed summary when the tool emitted one; null = tool is BROKEN. */
  summary: AuditSummary | null;
  /** Why parsing failed (only when summary is null). */
  brokenReason?: string;
}

export interface HealthReport {
  results: ToolHealth[];
  /** ok = all tools ok; warn = soft findings only; fail = any fail OR any broken tool. */
  overall: 'ok' | 'warn' | 'fail';
}

/**
 * Extract the last parseable JSONL summary line from a tool's stdout.
 * Tools print human-readable report lines too; the summary contract is
 * "exactly one JSON object line", conventionally last — scanning backwards
 * tolerates report noise without trusting anything but a valid line.
 */
export function extractSummaryLine(stdout: string): AuditSummary | null {
  const lines = stdout.split('\n').filter(l => l.trim().startsWith('{'));
  for (const line of lines.reverse()) {
    try {
      return parseSummary(line.trim());
    } catch {
      // Not the summary line (e.g. JSON-ish report output) — keep scanning.
    }
  }
  return null;
}

/** Pure aggregation of per-tool results into the overall verdict. */
export function aggregateHealth(results: ToolHealth[]): HealthReport {
  let overall: HealthReport['overall'] = 'ok';
  for (const result of results) {
    if (result.summary === null || result.summary.status === 'fail') {
      overall = 'fail';
      break;
    }
    if (result.summary.status === 'warn') {
      overall = 'warn';
    }
  }
  return { results, overall };
}

/**
 * Compose the BROKEN reason from the exec error, preferring the tool's own
 * stderr diagnostics — the weekly report artifact is often the only place a
 * broken tool gets debugged from.
 */
function describeBrokenTool(error: unknown): string {
  const execError = error as { stderr?: string | Buffer };
  const stderrLine =
    typeof execError.stderr === 'string' ? execError.stderr.trim().split('\n').at(-1) : undefined;
  const errorLine = error instanceof Error ? error.message.split('\n')[0] : String(error);
  return stderrLine !== undefined && stderrLine.length > 0
    ? `${errorLine} — ${stderrLine}`
    : errorLine;
}

/**
 * Per-tool subprocess budget. A hung tool (deadlock, infinite loop) must
 * fail fast into the BROKEN state the aggregator exists to report — not
 * block the sequential loop until the workflow-level timeout.
 *
 * Budget constraint: the roster's worst case (HEALTH_TOOLS.length ×
 * TOOL_TIMEOUT_MS) must stay inside the weekly-audit workflow's
 * `timeout-minutes`, with setup room left over (install and build). The
 * measured per-tool max is ~5.5s (dev:stale-debug), so 2 minutes is ample.
 * The test in health.test.ts pins this against the workflow's timeout.
 */
export const TOOL_TIMEOUT_MS = 2 * 60 * 1000;

/** Run one tool as a real subprocess; never throws (captures exit + output). */
function runTool(tool: string): ToolHealth {
  let stdout: string;
  // Carried past the try so the no-summary fall-through can still surface
  // the crash's own diagnostics: a tool that prints partial non-summary
  // stdout ("Loading…") before dying non-zero must not lose its stderr
  // root-cause line to the generic no-summary message.
  let caughtError: unknown;
  try {
    stdout = execFileSync('pnpm', ['ops', tool, '--summary'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
      timeout: TOOL_TIMEOUT_MS,
    });
  } catch (error) {
    // Non-zero exit still usually carries the summary line on stdout —
    // a failing audit is a finding, not a broken tool.
    caughtError = error;
    const execError = error as { stdout?: string | Buffer };
    stdout = typeof execError.stdout === 'string' ? execError.stdout : '';
    if (stdout.length === 0) {
      return { tool, summary: null, brokenReason: describeBrokenTool(error) };
    }
  }

  const summary = extractSummaryLine(stdout);
  if (summary === null) {
    return {
      tool,
      summary: null,
      brokenReason:
        caughtError === undefined
          ? 'no parseable JSONL summary line on stdout'
          : `no parseable JSONL summary line on stdout — ${describeBrokenTool(caughtError)}`,
    };
  }
  return { tool, summary };
}

const STATUS_ICON = { ok: '✅', warn: '⚠️', fail: '❌' } as const;

/**
 * Render the consolidated report. Markdown-flavored plain text — readable in
 * a terminal AND saved as the `--report-file` run artifact by the weekly
 * workflow (Discord gets only a short pointer, one message of at most two
 * lines, built from the sidecar).
 */
export function formatHealthReport(report: HealthReport, measuredRef?: string): string {
  const lines: string[] = [];
  lines.push(`## Audit health: ${STATUS_ICON[report.overall]} ${report.overall.toUpperCase()}`);
  // Directly under the header, where a reader of the report sees it first.
  // Every number below is measured against THIS tree; the scheduled run's
  // trigger ref (always the default branch) says nothing about which tree
  // that is.
  if (measuredRef !== undefined) {
    lines.push(measuredRef);
  }
  lines.push('');
  for (const { tool, summary, brokenReason } of report.results) {
    if (summary === null) {
      lines.push(`- 💥 **${tool}** — TOOL BROKEN: ${brokenReason ?? 'unknown'}`);
    } else {
      const baselineNote = summary.baseline > 0 ? ` (baseline ${summary.baseline})` : '';
      lines.push(
        `- ${STATUS_ICON[summary.status]} **${tool}** — ${summary.findings} finding(s)${baselineNote}`
      );
    }
  }
  return lines.join('\n');
}

/**
 * Printed in place of the per-advisory detail when the report's destinations
 * are public (see `runHealth`'s `publicLog`). Pinned verbatim by the
 * redaction tests in health.test.ts.
 */
const ADVISORY_DETAIL_WITHHELD_NOTICE =
  'Advisory detail withheld from this public log; run `pnpm ops security:advisories` locally.';

/**
 * CLI shell for `pnpm ops health`. With `reportFile`, the sections printed from
 * the `## Audit health` header onward are ALSO written there as Markdown, plus
 * a JSON verdict sidecar at `<reportFile>.json`; stdout is unchanged.
 */
export function runHealth(
  options: {
    noFail?: boolean;
    rootDir?: string;
    reportFile?: string;
    /**
     * True when both output destinations (the step log and the report
     * artifact) are public: the per-advisory detail block is withheld.
     * Defaults from the CI environment (`GITHUB_ACTIONS`/`CI`), resolved here
     * so tests can pin either side without mutating `process.env`.
     */
    publicLog?: boolean;
  } = {}
): HealthReport {
  console.log(chalk.dim(`Running ${HEALTH_TOOLS.length} audit tools…`));
  const results: ToolHealth[] = [];
  for (const tool of HEALTH_TOOLS) {
    console.log(chalk.dim(`  → ${tool}`));
    results.push(runTool(tool));
  }

  const rootDir = options.rootDir ?? process.cwd();

  // Every string printed from the header onward is also collected here, so the
  // report file is the printed text itself — nothing is re-run or re-rendered.
  const sections: string[] = [];
  const emit = (text: string): void => {
    console.log(text);
    sections.push(text);
  };

  const report = aggregateHealth(results);
  const measuredRef = formatMeasuredRef(describeMeasuredRef(rootDir));
  console.log('');
  emit(formatHealthReport(report, measuredRef));

  // Report-only context sections (security surface, ratchet margins, docs
  // orphans) — printed after the tool bullets, NEVER part of the verdict or
  // the exit code. Every collector degrades in place rather than throwing.
  emit('');

  // Fetch the full advisory list ONCE and derive the alerts-count bullet from
  // it, rather than paying a second live call to the same endpoint.
  const advisorySurface = collectOpenAdvisories(rootDir);
  const alertsCount: SecurityCount = advisorySurface.available
    ? { available: true, count: advisorySurface.advisories.length }
    : { available: false, reason: advisorySurface.reason };
  emit(formatHealthExtras(collectHealthExtras(rootDir, alertsCount)));

  // Actionable advisory detail (below the bare alert count). Printed only when
  // there's something to act on — a clean/unavailable state is already conveyed
  // by the count bullet above. This repo is public and both the CI log and the
  // report artifact are public, while Dependabot alerts are maintainer-only, so
  // a public destination gets the withheld notice instead of per-advisory
  // detail (package names, GHSA ids, vulnerable ranges); the count above stays
  // public. Both sides of the gate are pinned in health.test.ts; the env
  // semantics live in resolvePublicLog's JSDoc.
  const publicLog = options.publicLog ?? resolvePublicLog(process.env);
  if (advisorySurface.available && advisorySurface.advisories.length > 0) {
    emit('');
    if (publicLog) {
      emit(ADVISORY_DETAIL_WITHHELD_NOTICE);
    } else {
      emit(formatAdvisoriesReport(advisorySurface));
    }
  }

  // Repo deletion-safety (guard:repo-settings). Report-only here, like the
  // advisory block above: the guard hard-fails on its own invocation, and the
  // weekly report carries it so a re-armed auto-delete surfaces on cadence
  // rather than only when someone runs the guard. It is NOT a HEALTH_TOOLS
  // entry — that roster is summary-capable audit-class tools, and this is a
  // binary sync-check with no --summary line. The `delete_branch_on_merge`
  // value and finding messages are maintainer-only on a public destination
  // (REST withholds the field unauthenticated; ruleset facts ARE public —
  // probed for TASK-1621), so on a public log the formatter replaces them with
  // the withheld notice — the same `publicLog` gate as the advisory block.
  // The severities stay public, so the bool is inferable whenever a branch is
  // deletion-reachable — accepted deliberately, alarm over secrecy.
  emit('');
  emit('### Repo deletion safety (report-only)');
  emit(formatRepoSettingsReport(collectRepoSettings(), publicLog));

  if (options.reportFile !== undefined) {
    writeHealthReportFiles(
      options.reportFile,
      buildHealthReportText(sections),
      buildHealthSummary(report, measuredRef)
    );
  }

  if (report.overall === 'fail' && options.noFail !== true) {
    process.exitCode = 1;
  }
  return report;
}
