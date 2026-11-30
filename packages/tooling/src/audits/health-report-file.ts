/**
 * The `--report-file` artifact of `pnpm ops health`: the Markdown report plus
 * a JSON sidecar (`<path>.json`) carrying the verdict summary that
 * `health:post-webhook` turns into its one-message (at most two lines) Discord
 * pointer.
 *
 * Kept apart from `health.ts` so the aggregator stays under its size budget
 * and the sidecar contract has one definition shared by writer and reader.
 */

import { writeFileSync } from 'node:fs';

export type HealthOverall = 'ok' | 'warn' | 'fail';
export type HealthToolStatus = 'ok' | 'warn' | 'fail' | 'broken';

/** Sidecar shape: the verdict, the measured ref, and one row per roster tool. */
export interface HealthSummaryJson {
  overall: HealthOverall;
  /**
   * The `_Measured: …_` annotation line, or null. `buildHealthSummary` passes
   * its argument through unchanged, and null is a valid input (pinned by the
   * null-passes-through test in health-report-file.test.ts); the production
   * caller (`runHealth`, via `formatMeasuredRef`) always supplies a string.
   */
  measuredRef: string | null;
  tools: { tool: string; status: HealthToolStatus; findings: number | null }[];
}

/** Minimal structural view of a per-tool result (avoids importing health.ts). */
interface ToolResultLike {
  tool: string;
  summary: { status: 'ok' | 'warn' | 'fail'; findings: number } | null;
}

/** Pure: build the sidecar summary from the aggregated results. */
export function buildHealthSummary(
  report: { overall: HealthOverall; results: ToolResultLike[] },
  measuredRef: string | null
): HealthSummaryJson {
  return {
    overall: report.overall,
    measuredRef,
    tools: report.results.map(({ tool, summary }) =>
      summary === null
        ? { tool, status: 'broken' as const, findings: null }
        : { tool, status: summary.status, findings: summary.findings }
    ),
  };
}

/**
 * Pure: join the printed sections (the same strings `runHealth` logs, from the
 * `## Audit health` header onward) into the Markdown report text.
 */
export function buildHealthReportText(sections: readonly string[]): string {
  return `${sections.join('\n')}\n`;
}

/** Writes the Markdown report to `reportPath` and the sidecar to `<reportPath>.json`. */
export function writeHealthReportFiles(
  reportPath: string,
  reportText: string,
  summary: HealthSummaryJson
): void {
  writeFileSync(reportPath, reportText, 'utf-8');
  writeFileSync(`${reportPath}.json`, `${JSON.stringify(summary, null, 2)}\n`, 'utf-8');
}

const OVERALL_VALUES: readonly string[] = ['ok', 'warn', 'fail'];
const TOOL_STATUS_VALUES: readonly string[] = ['ok', 'warn', 'fail', 'broken'];

/** Parses sidecar text; returns null when it is not a well-formed summary. */
export function parseHealthSummary(raw: string): HealthSummaryJson | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const candidate = value as Partial<HealthSummaryJson>;
  if (typeof candidate.overall !== 'string' || !OVERALL_VALUES.includes(candidate.overall)) {
    return null;
  }
  if (candidate.measuredRef !== null && typeof candidate.measuredRef !== 'string') {
    return null;
  }
  // A run always has tools, so an empty roster is a malformed (hollow) sidecar.
  if (!Array.isArray(candidate.tools) || candidate.tools.length === 0) {
    return null;
  }
  for (const row of candidate.tools as unknown[]) {
    const entry = row as { tool?: unknown; status?: unknown; findings?: unknown } | null;
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof entry.tool !== 'string' ||
      typeof entry.status !== 'string' ||
      !TOOL_STATUS_VALUES.includes(entry.status) ||
      (entry.findings !== null && typeof entry.findings !== 'number')
    ) {
      return null;
    }
  }
  return candidate as HealthSummaryJson;
}
