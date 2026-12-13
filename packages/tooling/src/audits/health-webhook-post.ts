/**
 * `pnpm ops health:post-webhook` — posts a ONE-message pointer to the weekly
 * `pnpm ops health` result into the audit-health Discord webhook: a verdict
 * line, then the measured ref with links to the full report and the run. The
 * full report is the `weekly-audit-report` run artifact, not chat content.
 *
 * The verdict comes from the JSON sidecar (`<file>.json`) that
 * `pnpm ops health --report-file <file>` writes next to the Markdown report.
 *
 * Kept as a real ops command rather than workflow shell per the "no
 * standalone scripts" rule: the pointer needs unit-testable string handling,
 * not a bash one-liner.
 */

import { readFileSync, statSync } from 'node:fs';
import chalk from 'chalk';
import { parseHealthSummary, type HealthSummaryJson } from './health-report-file.js';

const DEFAULT_REPORT_FILE = 'health-report.md';

/** Retry budget for a 429'd POST: the first attempt plus this many retries. */
const MAX_RETRIES = 2;
/** Wait applied when Discord sends no usable `Retry-After` header. */
const DEFAULT_RETRY_DELAY_MS = 1_000;
/** Ceiling on any honored `Retry-After`, so a garbled header cannot hang the workflow. */
const MAX_RETRY_DELAY_MS = 60_000;
/** Per-attempt ceiling on one webhook POST, so a hung request fails fast instead of stalling the job. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Discord snowflake: a 64-bit id rendered as 17 to 20 decimal digits. */
const DISCORD_SNOWFLAKE = /^\d{17,20}$/;
/** Most not-ok tool names listed on the pointer's first line. */
const MAX_LISTED_TOOLS = 5;
/**
 * Ceiling on the `_Measured: …_` segment, so one bloated annotation (many
 * remote refs on one commit) cannot crowd the links out of the content limit.
 */
export const MAX_MEASURED_REF_CHARS = 300;
/** Discord rejects any message content longer than this many characters. */
const MAX_DISCORD_CONTENT_CHARS = 2000;

interface PostWebhookOptions {
  /** Markdown report path; its sidecar is `<file>.json`. Defaults to `health-report.md`. */
  file?: string;
}

/** Links the pointer may carry; each is omitted when absent. */
export interface AuditPointerLinks {
  reportUrl?: string;
  runUrl?: string;
}

const OVERALL_ICON = { ok: '✅', warn: '⚠️', fail: '❌' } as const;

/**
 * Truncate to `max` characters with a trailing `…` when over (the ellipsis
 * counts toward `max`, so the result never exceeds it). The cut is
 * surrogate-safe: it backs off one code unit rather than splitting a surrogate
 * pair (an emoji at the boundary). A non-positive max yields the empty string.
 * Pinned by the truncation tests in health-webhook-post.test.ts.
 */
export function truncateWithEllipsis(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  if (max <= 0) {
    return '';
  }
  const lastKept = text.charCodeAt(max - 2);
  const cut = lastKept >= 0xd800 && lastKept <= 0xdbff ? max - 2 : max - 1;
  return `${text.slice(0, cut)}…`;
}

/**
 * The measured ref is the `_Measured: …_` italic segment, so a truncated ref
 * re-closes with `_` (the reserved code unit keeps the segment within
 * `MAX_MEASURED_REF_CHARS`). Pinned by the measuredRef truncation tests in
 * health-webhook-post.test.ts.
 */
function truncateMeasuredRef(ref: string): string {
  if (ref.length <= MAX_MEASURED_REF_CHARS) {
    return ref;
  }
  const truncated = truncateWithEllipsis(ref, MAX_MEASURED_REF_CHARS - 1);
  return ref.endsWith('_') ? `${truncated}_` : truncated;
}

/**
 * The final guard on Discord's content limit. An over-limit pointer is cut in
 * the verdict line rather than from the tail: the line after it carries the
 * measured ref and the links, which a tail cut would drop first. The
 * whole-body tail cut stays as the fallback for a single-line body, and for a
 * second line too long to keep beside even a one-character verdict line. That
 * whole-body tail cut is a raw character cut, so it can land inside a `<url>`
 * wrapper and leave it unclosed; Discord then shows that link as plain text.
 * This is accepted for that degenerate case.
 * Pinned by 'caps the whole pointer at 2000 characters as the final guard' and
 * the boundary test in health-webhook-post.test.ts.
 */
function capPointerAtDiscordLimit(body: string): string {
  if (body.length <= MAX_DISCORD_CONTENT_CHARS) {
    return body;
  }
  const newlineAt = body.indexOf('\n');
  const tail = newlineAt === -1 ? '' : body.slice(newlineAt + 1);
  // +1 reserves the joining newline: above MAX - 2 the tail leaves no room
  // for even one verdict character beside it, so the tail-cut fallback applies.
  if (tail === '' || tail.length > MAX_DISCORD_CONTENT_CHARS - 2) {
    return truncateWithEllipsis(body, MAX_DISCORD_CONTENT_CHARS);
  }
  const verdictBudget = MAX_DISCORD_CONTENT_CHARS - tail.length - 1;
  return `${truncateWithEllipsis(body.slice(0, newlineAt), verdictBudget)}\n${tail}`;
}

/**
 * Pure: the at-most-two-line pointer. Line 1 is the verdict and the count of
 * tools whose status is not ok (NOT summed findings: findings on an ok tool
 * are baselined). Line 2 is the measured ref and the links, every URL wrapped
 * in `<…>` so Discord renders no embed. A broken tool turns the icon to 💥.
 * The whole pointer stays within Discord's content limit: an over-long
 * measured ref is truncated first with its italic re-closed, and the final
 * guard cuts the verdict line before the tail so the ref-and-links line
 * survives.
 */
export function formatAuditPointer(summary: HealthSummaryJson, links: AuditPointerLinks): string {
  const notOk = summary.tools.filter(entry => entry.status !== 'ok');
  const icon = summary.tools.some(entry => entry.status === 'broken')
    ? '💥'
    : OVERALL_ICON[summary.overall];
  let first = `Audit health: ${icon} ${summary.overall.toUpperCase()} — ${notOk.length} of ${summary.tools.length} tools not ok`;
  if (notOk.length > 0) {
    const listed = notOk
      .slice(0, MAX_LISTED_TOOLS)
      .map(entry => `${entry.tool} (${entry.status})`)
      .join(', ');
    const extra = notOk.length - MAX_LISTED_TOOLS;
    first += `: ${listed}${extra > 0 ? `, +${extra} more` : ''}`;
  }
  const parts = [
    ...(summary.measuredRef !== null ? [truncateMeasuredRef(summary.measuredRef)] : []),
    ...(links.reportUrl !== undefined ? [`report: <${links.reportUrl}>`] : []),
    ...(links.runUrl !== undefined ? [`run: <${links.runUrl}>`] : []),
  ];
  const body = parts.length === 0 ? first : `${first}\n${parts.join(' · ')}`;
  return capPointerAtDiscordLimit(body);
}

/** Pure: the single-line pointer posted when the verdict summary cannot be read. */
export function formatUnknownPointer(links: AuditPointerLinks): string {
  const base = 'Audit health: ❓ verdict unknown (no report summary)';
  return links.runUrl === undefined ? base : `${base} · run: <${links.runUrl}>`;
}

/**
 * Pure: the single-line pointer posted when a run produced no report at all
 * (the audit step failed before writing it). Only meaningful inside a run, so
 * the run link is required.
 */
export function formatNoReportPointer(runUrl: string): string {
  return `Audit health: ❓ no report produced (the audit step failed before writing it) · run: <${runUrl}>`;
}

/** The Actions run URL when GitHub's default env describes a run; otherwise undefined. */
function resolveRunUrl(env: NodeJS.ProcessEnv): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = env;
  if (!server || !repo || !runId) {
    return undefined;
  }
  return `${server}/${repo}/actions/runs/${runId}`;
}

/** Parses the optional report URL; null means set but not an https URL. */
function resolveReportUrl(raw: string | undefined): string | undefined | null {
  if (raw === undefined || raw === '') {
    return undefined;
  }
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the POST target: the configured webhook plus `?wait=true`. Per
 * Discord's webhook-execute documentation the flag makes the response wait on
 * server-side confirmation of the send rather than returning 204 immediately —
 * not probed against the live API here, so treat that as documented rather
 * than verified. Built through `URL` rather than string concatenation because
 * the configured webhook may already carry a query string. Returns null when
 * the configured value is not a parseable absolute URL.
 *
 * When `threadId` is a non-empty string, `thread_id` is set on the URL so the
 * message lands in that thread instead of the webhook's channel. Discord
 * documents the param (Execute Webhook, `thread_id`) and rejects a thread that
 * is not in the webhook's own channel; this was not probed against the live
 * API. `set` rather than `append` means the env value overrides any
 * `thread_id` already present in the configured URL.
 */
function resolveWebhookTarget(webhookUrl: string, threadId?: string): string | null {
  try {
    const url = new URL(webhookUrl);
    url.searchParams.set('wait', 'true');
    if (threadId !== undefined && threadId !== '') {
      url.searchParams.set('thread_id', threadId);
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Reads Discord's `Retry-After` (seconds, possibly fractional) into a bounded
 * millisecond wait. An absent, non-numeric, or negative header falls back to
 * `DEFAULT_RETRY_DELAY_MS`; anything larger than `MAX_RETRY_DELAY_MS` is
 * clamped down to it.
 */
function retryDelayMs(response: Response): number {
  const header = response.headers.get('Retry-After');
  const seconds = header === null ? Number.NaN : Number.parseFloat(header);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return DEFAULT_RETRY_DELAY_MS;
  }
  return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * An AbortSignal that aborts after `ms`, plus a `cancel` that disarms the
 * timer. Built on `AbortController` + `setTimeout` rather than
 * `AbortSignal.timeout` because Node's built-in timer does not follow vitest
 * fake timers (probed: still un-aborted after advancing the mocked clock past
 * the delay), and cancelling lets a finished attempt release the event loop.
 */
function createTimeoutSignal(ms: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Discord webhook request timed out after ${ms}ms`));
  }, ms);
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

/**
 * POSTs one message. A 429 is retried up to `MAX_RETRIES` times after the
 * header-derived wait; every other non-ok status is terminal on the first
 * response. Exhausting the retries throws the same error shape as any other
 * failure. Each attempt gets its own `REQUEST_TIMEOUT_MS` signal; a timed-out
 * attempt rejects and is not retried.
 */
async function postMessage(postUrl: string, content: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const timeout = createTimeoutSignal(REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(postUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The bot's own Discord client sets `allowedMentions` globally; this raw
        // fetch inherits nothing, so content containing @everyone or a role
        // mention would ping the channel without this.
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        signal: timeout.signal,
      });
    } finally {
      timeout.cancel();
    }
    if (response.ok) {
      return;
    }
    if (response.status === 429 && attempt < MAX_RETRIES) {
      await sleep(retryDelayMs(response));
      continue;
    }
    throw new Error(`Discord webhook responded ${response.status} ${response.statusText}`);
  }
}

type SummaryRead =
  | { kind: 'ok'; summary: HealthSummaryJson }
  | { kind: 'unknown' }
  | { kind: 'absent' }
  | { kind: 'error'; message: string };

/**
 * Reads the sidecar. Missing or unparseable sidecar with a report present is
 * "unknown"; both missing is "absent" (an earlier step failed before the
 * audit ran — the documented no-op); any other read error is a real failure.
 */
function readSummary(filePath: string): SummaryRead {
  const sidecarPath = `${filePath}.json`;
  try {
    const summary = parseHealthSummary(readFileSync(sidecarPath, 'utf-8'));
    return summary === null ? { kind: 'unknown' } : { kind: 'ok', summary };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      const message = error instanceof Error ? error.message : String(error);
      return { kind: 'error', message: `Failed to read ${sidecarPath}: ${message}` };
    }
  }
  try {
    statSync(filePath);
    return { kind: 'unknown' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'absent' };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { kind: 'error', message: `Failed to read ${filePath}: ${message}` };
  }
}

/**
 * Posts the one-message pointer. An unset webhook URL, and a missing report
 * (both report and sidecar ENOENT) outside an Actions run, are documented
 * degrades (exit 0). Inside a run a missing report posts a "no report
 * produced" line and exits 1; an unreadable summary posts a "verdict unknown"
 * line and exits 1; an invalid report URL posts the pointer without the link
 * and exits 1; so does any other config or delivery failure. The workflow
 * step's `continue-on-error: true` isolates that exit from the aggregator's
 * own audit verdict, and the workflow's separate "Fail on post-webhook error"
 * step fails the job when it fails.
 */
export async function runHealthWebhookPost(options: PostWebhookOptions = {}): Promise<void> {
  const filePath = options.file ?? DEFAULT_REPORT_FILE;
  const webhookUrl = process.env.DISCORD_AUDIT_WEBHOOK_URL;

  if (webhookUrl === undefined || webhookUrl === '') {
    console.log('DISCORD_AUDIT_WEBHOOK_URL not configured — report is in the step log only.');
    return;
  }

  // Unset and empty both mean "no thread": GitHub renders an unset `vars.X`
  // as an empty string. A set value that is not a snowflake is a config
  // failure, checked before any POST for the same reason as the URL below.
  const threadId = process.env.DISCORD_AUDIT_THREAD_ID ?? '';
  if (threadId !== '' && !DISCORD_SNOWFLAKE.test(threadId)) {
    console.error(
      chalk.red('DISCORD_AUDIT_THREAD_ID is not a Discord snowflake — nothing was posted.')
    );
    process.exitCode = 1;
    return;
  }

  // Resolved once, before any POST: a malformed webhook URL is a config
  // failure, not a degrade — posting nothing while exiting 0 would hide it.
  const postUrl = resolveWebhookTarget(webhookUrl, threadId);
  if (postUrl === null) {
    console.error(chalk.red('DISCORD_AUDIT_WEBHOOK_URL is not a valid URL — nothing was posted.'));
    process.exitCode = 1;
    return;
  }

  // The report URL is a secret (a private host), so its value is never logged.
  // An invalid value drops only the link: the verdict is still delivered, and
  // the exit code still reddens the step so the misconfiguration is seen.
  const resolvedReportUrl = resolveReportUrl(process.env.DISCORD_AUDIT_REPORT_URL);
  if (resolvedReportUrl === null) {
    console.error(
      chalk.red(
        'DISCORD_AUDIT_REPORT_URL is not a valid https URL — posting the pointer without the report link.'
      )
    );
    process.exitCode = 1;
  }
  const runUrl = resolveRunUrl(process.env);
  const links: AuditPointerLinks = { reportUrl: resolvedReportUrl ?? undefined, runUrl };

  const read = readSummary(filePath);
  if (read.kind === 'absent' && runUrl === undefined) {
    console.log(`No ${filePath} (an earlier step failed before the audit ran) — nothing to post.`);
    return;
  }
  if (read.kind === 'error') {
    console.error(chalk.red(read.message));
    process.exitCode = 1;
    return;
  }

  let content: string;
  if (read.kind === 'ok') {
    content = formatAuditPointer(read.summary, links);
  } else if (read.kind === 'unknown') {
    content = formatUnknownPointer(links);
  } else {
    // Absent inside a run (runUrl is defined: the no-run case returned above).
    content = formatNoReportPointer(runUrl ?? '');
    console.error(chalk.red(`No ${filePath} — the audit step failed before writing it.`));
    process.exitCode = 1;
  }
  // An unreadable summary is a failure even when the pointer is delivered.
  if (read.kind === 'unknown') {
    console.error(chalk.red(`${filePath}.json is missing or unparseable — verdict unknown.`));
    process.exitCode = 1;
  }

  try {
    await postMessage(postUrl, content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(`Failed to post health pointer to Discord: ${message}`));
    process.exitCode = 1;
    return;
  }
  console.log(chalk.green('Posted the audit pointer to Discord.'));
}
