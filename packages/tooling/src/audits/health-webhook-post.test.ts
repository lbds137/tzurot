/**
 * Tests for `pnpm ops health:post-webhook`. Mocks the two seams the command
 * crosses: `node:fs` (report + sidecar reads) and global `fetch` (Discord POST).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
  statSync: vi.fn(),
}));

vi.mock('chalk', () => ({
  default: { red: (s: string) => s, green: (s: string) => s },
}));

import { readFileSync, statSync } from 'node:fs';
import {
  formatAuditPointer,
  formatNoReportPointer,
  formatUnknownPointer,
  runHealthWebhookPost,
  truncateWithEllipsis,
  MAX_MEASURED_REF_CHARS,
} from './health-webhook-post.js';
import type { HealthSummaryJson } from './health-report-file.js';

const WEBHOOK_URL = 'https://discord.example.com/webhook';
const REPORT_URL = 'https://hub.example.test/audit/latest';
const RUN_URL = 'https://github.example.test/org/repo/actions/runs/42';
const SNOWFLAKE = '123456789012345678';

function jsonResponse(status: number, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: (name: string) => headers[name] ?? null },
  } as unknown as Response;
}

function bodyOf(call: unknown): { content: string; allowed_mentions?: { parse: string[] } } {
  const [, init] = call as [string, RequestInit];
  return JSON.parse(init.body as string) as {
    content: string;
    allowed_mentions?: { parse: string[] };
  };
}

function summaryOf(overrides: Partial<HealthSummaryJson> = {}): HealthSummaryJson {
  return {
    overall: 'ok',
    measuredRef: '_Measured: origin/develop @ deadbee_',
    tools: [
      { tool: 'guard:boundaries', status: 'ok', findings: 0 },
      { tool: 'commands:audit', status: 'ok', findings: 3 },
    ],
    ...overrides,
  };
}

/**
 * Routes `readFileSync` by path: a string is the content, an Error is thrown.
 * `statSync` (the report existence probe) follows the same table.
 */
function mockFiles(files: Record<string, string | Error>): void {
  vi.mocked(statSync).mockImplementation(((p: string) => {
    const entry = files[p];
    if (entry === undefined) {
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    }
    if (entry instanceof Error) {
      throw entry;
    }
    return {};
  }) as unknown as typeof statSync);
  vi.mocked(readFileSync).mockImplementation(((p: string) => {
    const entry = files[p];
    if (entry === undefined) {
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    }
    if (entry instanceof Error) {
      throw entry;
    }
    return entry;
  }) as unknown as typeof readFileSync);
}

/** Report + sidecar both present, the sidecar carrying `summary`. */
function mockHealthyFiles(summary: HealthSummaryJson = summaryOf()): void {
  mockFiles({
    'health-report.md': '## Audit health: ✅ OK\n',
    'health-report.md.json': JSON.stringify(summary),
  });
}

describe('truncateWithEllipsis', () => {
  it('returns input at or under max unchanged, and appends the ellipsis only past max', () => {
    expect(truncateWithEllipsis('short', 10)).toBe('short');
    expect(truncateWithEllipsis('exactlyten', 10)).toBe('exactlyten');

    const truncated = truncateWithEllipsis('elevenchars', 10);
    expect(truncated.length).toBe(10);
    expect(truncated.endsWith('…')).toBe(true);
  });

  it('yields the empty string for a non-positive max, and a lone ellipsis at max 1', () => {
    expect(truncateWithEllipsis('abc', 0)).toBe('');
    expect(truncateWithEllipsis('abc', -1)).toBe('');
    expect(truncateWithEllipsis('abc', 1)).toBe('…');
  });
});

describe('formatAuditPointer', () => {
  it('is one verdict line plus one link line, with every URL wrapped in <>', () => {
    const text = formatAuditPointer(summaryOf(), { reportUrl: REPORT_URL, runUrl: RUN_URL });

    expect(text.split('\n')).toEqual([
      'Audit health: ✅ OK — 0 of 2 tools not ok',
      `_Measured: origin/develop @ deadbee_ · report: <${REPORT_URL}> · run: <${RUN_URL}>`,
    ]);
  });

  it('never carries report body content', () => {
    const text = formatAuditPointer(summaryOf(), { reportUrl: REPORT_URL, runUrl: RUN_URL });

    expect(text).not.toContain('##');
    expect(text.split('\n').length).toBeLessThanOrEqual(2);
  });

  it('counts tools that are not ok, not summed findings (baselined findings on an ok tool)', () => {
    const text = formatAuditPointer(
      summaryOf({
        tools: [
          { tool: 'guard:boundaries', status: 'ok', findings: 40 },
          { tool: 'commands:audit', status: 'ok', findings: 12 },
          { tool: 'dev:stale-debug', status: 'warn', findings: 1 },
        ],
        overall: 'warn',
      }),
      {}
    );

    expect(text.split('\n')[0]).toBe(
      'Audit health: ⚠️ WARN — 1 of 3 tools not ok: dev:stale-debug (warn)'
    );
  });

  it('omits the report: part when no report URL is given', () => {
    const text = formatAuditPointer(summaryOf(), { runUrl: RUN_URL });

    expect(text.split('\n')[1]).toBe(`_Measured: origin/develop @ deadbee_ · run: <${RUN_URL}>`);
    expect(text).not.toContain('report:');
  });

  it('omits the run: part when no run URL is given, and line 2 entirely when nothing is left', () => {
    expect(formatAuditPointer(summaryOf(), { reportUrl: REPORT_URL })).not.toContain('run:');
    expect(formatAuditPointer(summaryOf({ measuredRef: null }), {})).toBe(
      'Audit health: ✅ OK — 0 of 2 tools not ok'
    );
  });

  it('lists at most 5 not-ok tools and counts the rest', () => {
    const tools = Array.from({ length: 7 }, (_, index) => ({
      tool: `tool-${index}`,
      status: 'fail' as const,
      findings: 1,
    }));

    const first = formatAuditPointer(summaryOf({ overall: 'fail', tools }), {}).split('\n')[0];

    expect(first).toContain('7 of 7 tools not ok');
    expect(first).toContain('tool-4 (fail)');
    expect(first).not.toContain('tool-5');
    expect(first).toContain('+2 more');
  });

  it('uses the broken icon when any tool is broken, and names it with its status', () => {
    const first = formatAuditPointer(
      summaryOf({
        overall: 'fail',
        tools: [{ tool: 'commands:audit', status: 'broken', findings: null }],
      }),
      {}
    ).split('\n')[0];

    expect(first).toBe('Audit health: 💥 FAIL — 1 of 1 tools not ok: commands:audit (broken)');
  });

  /** A high surrogate not followed by its low half: a surrogate pair split by a code-unit cut. */
  const NO_LONE_HIGH_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

  /**
   * An italic-wrapped ref whose 🔥's high surrogate lands at `emojiIndex`, so a
   * code-unit cut can fall between the emoji's two halves.
   */
  function refWithEmojiAt(emojiIndex: number): string {
    return `_Measured: ${'a'.repeat(emojiIndex - 11)}🔥${'b'.repeat(30)}_`;
  }

  it('truncates an over-long measuredRef, keeping the whole pointer within Discord limits', () => {
    // ~200 remote refs on one commit is the unbounded shape formatMeasuredRef
    // can produce (it joins every ref without a cap of its own).
    const longRef = `_Measured: ${Array.from({ length: 200 }, (_, i) => `origin/release-branch-${i}`).join(', ')} @ deadbee_`;
    const text = formatAuditPointer(summaryOf({ measuredRef: longRef }), {
      reportUrl: REPORT_URL,
      runUrl: RUN_URL,
    });

    expect(text.length).toBeLessThanOrEqual(2000);
    // The truncation lands in the measured ref, never the links.
    expect(text).toContain(`report: <${REPORT_URL}> · run: <${RUN_URL}>`);
    expect(text).toContain('…');
    expect(text).not.toContain(longRef);
    expect(text.split('\n')[0]).toBe('Audit health: ✅ OK — 0 of 2 tools not ok');
    // The italic wrap survives truncation: the segment re-closes with `_`.
    const refSegment = text.split('\n')[1].split(' · ')[0];
    expect(refSegment.endsWith('…_')).toBe(true);
    expect(refSegment.length).toBeLessThanOrEqual(MAX_MEASURED_REF_CHARS);
  });

  it('caps the whole pointer at 2000 characters as the final guard', () => {
    // A pathological first line (absurd tool name) is the one shape the
    // measured-ref cap cannot prevent. The guard cuts the verdict line, so
    // the second line — the measured ref and both links — survives intact.
    const tools = [{ tool: 't'.repeat(3000), status: 'fail' as const, findings: 1 }];
    const text = formatAuditPointer(summaryOf({ overall: 'fail', tools }), {
      reportUrl: REPORT_URL,
      runUrl: RUN_URL,
    });

    expect(text.length).toBe(2000);
    const [first, second] = text.split('\n');
    expect(first.endsWith('…')).toBe(true);
    expect(second).toBe(
      `_Measured: origin/develop @ deadbee_ · report: <${REPORT_URL}> · run: <${RUN_URL}>`
    );
  });

  it('returns a 2000-character pointer unchanged and truncates a 2001-character one to exactly 2000 ending in …', () => {
    // A single-line pointer (measuredRef null, no links) drives the final
    // guard's whole-body fallback; the tool name pads the body to the exact
    // boundary, with the lengths computed rather than hardcoded.
    const pointerOf = (pad: number): string =>
      formatAuditPointer(
        summaryOf({
          overall: 'fail',
          measuredRef: null,
          tools: [{ tool: `tool-${'x'.repeat(pad)}`, status: 'fail', findings: 1 }],
        }),
        {}
      );
    const padToLimit = 2000 - pointerOf(0).length;

    const atLimit = pointerOf(padToLimit);
    expect(atLimit.length).toBe(2000);
    expect(atLimit.endsWith('(fail)')).toBe(true);

    const oneOver = pointerOf(padToLimit + 1);
    expect(oneOver.length).toBe(2000);
    expect(oneOver.endsWith('…')).toBe(true);
  });

  it('drops an emoji just outside the measuredRef cut window whole (no lone high surrogate)', () => {
    // The emoji sits just OUTSIDE the cut window: the cut reads index
    // MAX_MEASURED_REF_CHARS - 3 while the emoji's high surrogate sits at
    // MAX_MEASURED_REF_CHARS - 2, so both halves drop whole even without the back-off.
    const ref = refWithEmojiAt(MAX_MEASURED_REF_CHARS - 2);
    const text = formatAuditPointer(summaryOf({ measuredRef: ref }), {
      reportUrl: REPORT_URL,
      runUrl: RUN_URL,
    });

    expect(ref.length).toBe(MAX_MEASURED_REF_CHARS + 31);
    expect(text).not.toContain(ref);
    expect(NO_LONE_HIGH_SURROGATE.test(text)).toBe(false);
    expect(text.split('\n')[1].split(' · ')[0].length).toBeLessThanOrEqual(MAX_MEASURED_REF_CHARS);
  });

  it('backs the cut off one code unit when the emoji sits just inside it', () => {
    // One position earlier, the emoji's high surrogate is the last unit the
    // default cut would keep — exactly the split the back-off exists for.
    const ref = refWithEmojiAt(MAX_MEASURED_REF_CHARS - 3);
    const text = formatAuditPointer(summaryOf({ measuredRef: ref }), {});

    expect(NO_LONE_HIGH_SURROGATE.test(text)).toBe(false);
    expect(text.split('\n')[1].endsWith('…_')).toBe(true);
  });

  it('truncates an over-long measuredRef that does not end in _ and leaves the ellipsis bare', () => {
    // The re-closed `_` exists to restore the italic wrap; a ref that did not
    // end in `_` before the cut would gain a stray italic close if one were
    // appended.
    const longRef = `_Measured: ${'origin/release'.repeat(30)} @ deadbee`;
    const text = formatAuditPointer(summaryOf({ measuredRef: longRef }), {});

    expect(longRef.length).toBeGreaterThan(MAX_MEASURED_REF_CHARS);
    const refSegment = text.split('\n')[1].split(' · ')[0];
    expect(refSegment.length).toBeLessThanOrEqual(MAX_MEASURED_REF_CHARS);
    expect(refSegment.endsWith('…')).toBe(true);
    expect(refSegment.endsWith('…_')).toBe(false);
  });

  it('falls back to the whole-body cut when the second line cannot fit beside the verdict', () => {
    // A report URL long enough that the ref-and-links line alone exceeds the
    // room under a one-character verdict line — above MAX - 2 — leaves no
    // keep-the-tail option, so the guard cuts the whole body from the tail
    // instead.
    const longReportUrl = `https://hub.example.test/${'a'.repeat(2000)}`;
    const text = formatAuditPointer(summaryOf(), { reportUrl: longReportUrl });

    expect(text.length).toBe(2000);
    expect(text.endsWith('…')).toBe(true);
    expect(text.split('\n')[0]).toBe('Audit health: ✅ OK — 0 of 2 tools not ok');
    expect(text).not.toContain(longReportUrl);
  });

  it('renders the fail verdict with the fail icon', () => {
    const first = formatAuditPointer(
      summaryOf({
        overall: 'fail',
        tools: [{ tool: 'guard:boundaries', status: 'fail', findings: 2 }],
      }),
      {}
    ).split('\n')[0];

    expect(first).toBe('Audit health: ❌ FAIL — 1 of 1 tools not ok: guard:boundaries (fail)');
  });
});

describe('formatUnknownPointer', () => {
  it('is a single line with the run link, or bare without one', () => {
    expect(formatUnknownPointer({ runUrl: RUN_URL })).toBe(
      `Audit health: ❓ verdict unknown (no report summary) · run: <${RUN_URL}>`
    );
    expect(formatUnknownPointer({})).toBe('Audit health: ❓ verdict unknown (no report summary)');
  });
});

describe('formatNoReportPointer', () => {
  it('is a single line naming the missing report, with the run link wrapped in <>', () => {
    expect(formatNoReportPointer(RUN_URL)).toBe(
      `Audit health: ❓ no report produced (the audit step failed before writing it) · run: <${RUN_URL}>`
    );
  });
});

describe('runHealthWebhookPost', () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockFetch = vi.fn().mockResolvedValue(jsonResponse(200));
    vi.stubGlobal('fetch', mockFetch);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.DISCORD_AUDIT_WEBHOOK_URL = WEBHOOK_URL;
    delete process.env.DISCORD_AUDIT_THREAD_ID;
    delete process.env.DISCORD_AUDIT_REPORT_URL;
    delete process.env.GITHUB_SERVER_URL;
    delete process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_RUN_ID;
    process.exitCode = undefined;
    mockHealthyFiles();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.DISCORD_AUDIT_WEBHOOK_URL;
    delete process.env.DISCORD_AUDIT_THREAD_ID;
    delete process.env.DISCORD_AUDIT_REPORT_URL;
    delete process.env.GITHUB_SERVER_URL;
    delete process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_RUN_ID;
    process.exitCode = undefined;
  });

  function setRunEnv(): void {
    process.env.GITHUB_SERVER_URL = 'https://github.example.test';
    process.env.GITHUB_REPOSITORY = 'org/repo';
    process.env.GITHUB_RUN_ID = '42';
  }

  it('posts exactly ONE message built from the sidecar, with report and run links', async () => {
    process.env.DISCORD_AUDIT_REPORT_URL = REPORT_URL;
    setRunEnv();

    await runHealthWebhookPost();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(bodyOf(mockFetch.mock.calls[0]).content).toBe(
      [
        'Audit health: ✅ OK — 0 of 2 tools not ok',
        `_Measured: origin/develop @ deadbee_ · report: <${REPORT_URL}> · run: <${RUN_URL}>`,
      ].join('\n')
    );
    expect(process.exitCode).toBeUndefined();
  });

  it('keeps the post a single message however large the Markdown report is', async () => {
    mockFiles({
      'health-report.md': `## Audit health\n${'- a very long line\n'.repeat(5000)}`,
      'health-report.md.json': JSON.stringify(summaryOf()),
    });

    await runHealthWebhookPost();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(bodyOf(mockFetch.mock.calls[0]).content.length).toBeLessThan(2000);
    const { content } = bodyOf(mockFetch.mock.calls[0]);
    expect(content).not.toContain('- a very long line');
    expect(content.length).toBeLessThanOrEqual(500);
  });

  it('omits the report link when DISCORD_AUDIT_REPORT_URL is unset or empty', async () => {
    for (const value of [undefined, '']) {
      mockFetch.mockClear();
      if (value === undefined) {
        delete process.env.DISCORD_AUDIT_REPORT_URL;
      } else {
        process.env.DISCORD_AUDIT_REPORT_URL = value;
      }

      await runHealthWebhookPost();

      expect(bodyOf(mockFetch.mock.calls[0]).content).not.toContain('report:');
      expect(process.exitCode).toBeUndefined();
    }
  });

  it('omits the run link unless all three GitHub env vars are set', async () => {
    process.env.GITHUB_SERVER_URL = 'https://github.example.test';
    process.env.GITHUB_REPOSITORY = 'org/repo';

    await runHealthWebhookPost();

    expect(bodyOf(mockFetch.mock.calls[0]).content).not.toContain('run:');
  });

  it.each(['not-a-url', 'http://hub.example.test/audit'])(
    'posts the pointer without a report link, then exits 1, when DISCORD_AUDIT_REPORT_URL is not an https URL (%s)',
    async value => {
      process.env.DISCORD_AUDIT_REPORT_URL = value;

      await runHealthWebhookPost();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const { content } = bodyOf(mockFetch.mock.calls[0]);
      expect(content).toContain('Audit health: ✅ OK');
      expect(content).not.toContain('report:');
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('DISCORD_AUDIT_REPORT_URL'));
    }
  );

  it('never logs an invalid report URL value', async () => {
    process.env.DISCORD_AUDIT_REPORT_URL = 'http://secret-host.example.test/x';

    await runHealthWebhookPost();

    const logged = [...logSpy.mock.calls, ...errorSpy.mock.calls].flat().join('\n');
    expect(logged).not.toContain('secret-host');
  });

  describe('a valid report URL never reaches the logs', () => {
    const SECRET_HOST = 'secret-hub.example.test';

    function loggedText(): string {
      return [...logSpy.mock.calls, ...errorSpy.mock.calls].flat().join('\n');
    }

    beforeEach(() => {
      process.env.DISCORD_AUDIT_REPORT_URL = `https://${SECRET_HOST}/x`;
    });

    it('on a successful post', async () => {
      await runHealthWebhookPost();

      expect(bodyOf(mockFetch.mock.calls[0]).content).toContain(SECRET_HOST);
      expect(loggedText()).not.toContain(SECRET_HOST);
    });

    it('on a 500 response', async () => {
      mockFetch.mockResolvedValue(jsonResponse(500));

      await runHealthWebhookPost();

      expect(process.exitCode).toBe(1);
      expect(loggedText()).not.toContain(SECRET_HOST);
    });

    it('on a timeout', async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockImplementation(
          (_url: string, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            })
        );

        const run = runHealthWebhookPost();
        await vi.advanceTimersByTimeAsync(15_000);
        await run;

        expect(process.exitCode).toBe(1);
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('timed out'));
        expect(loggedText()).not.toContain(SECRET_HOST);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('does not fetch when DISCORD_AUDIT_WEBHOOK_URL is unset (exit-0 degrade)', async () => {
    delete process.env.DISCORD_AUDIT_WEBHOOK_URL;

    await runHealthWebhookPost();

    expect(mockFetch).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('not configured'));
  });

  it('is an exit-0 no-op when both the report and its sidecar are missing outside a run', async () => {
    mockFiles({});

    await runHealthWebhookPost();

    expect(mockFetch).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('nothing to post'));
  });

  it('posts a "no report produced" line and exits 1 when both files are missing inside a run', async () => {
    mockFiles({});
    setRunEnv();

    await runHealthWebhookPost();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const { content } = bodyOf(mockFetch.mock.calls[0]);
    expect(content).toContain('no report produced');
    expect(content).toContain(`<${RUN_URL}>`);
    expect(process.exitCode).toBe(1);
  });

  it('posts "verdict unknown" and exits 1 when the sidecar has an empty tools list', async () => {
    mockFiles({
      'health-report.md': '## Audit health\n',
      'health-report.md.json': JSON.stringify(summaryOf({ tools: [] })),
    });

    await runHealthWebhookPost();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(bodyOf(mockFetch.mock.calls[0]).content).toContain('verdict unknown');
    expect(process.exitCode).toBe(1);
  });

  it('posts "verdict unknown" and exits 1 when the sidecar is missing but the report exists', async () => {
    mockFiles({ 'health-report.md': '## Audit health\n' });
    setRunEnv();

    await runHealthWebhookPost();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(bodyOf(mockFetch.mock.calls[0]).content).toBe(
      `Audit health: ❓ verdict unknown (no report summary) · run: <${RUN_URL}>`
    );
    expect(process.exitCode).toBe(1);
  });

  it.each([
    '{not json',
    '[]',
    '{"overall":"great","measuredRef":null,"tools":[]}',
    '{"overall":"ok"}',
  ])(
    'posts "verdict unknown" and exits 1 when the sidecar is unparseable or malformed (%s)',
    async raw => {
      mockFiles({ 'health-report.md': '## Audit health\n', 'health-report.md.json': raw });

      await runHealthWebhookPost();

      expect(bodyOf(mockFetch.mock.calls[0]).content).toContain('verdict unknown');
      expect(process.exitCode).toBe(1);
    }
  );

  it('surfaces a NON-missing sidecar read error as a real failure (exit 1, no post)', async () => {
    mockFiles({
      'health-report.md': '## Audit health\n',
      'health-report.md.json': Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }),
    });

    await runHealthWebhookPost();

    expect(mockFetch).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to read'));
  });

  it('surfaces a NON-missing report read error as a real failure (exit 1, no post)', async () => {
    // The sidecar read misses (ENOENT) and the report existence probe itself
    // fails with a real error — the report-statSync arm of readSummary's
    // second catch.
    mockFiles({
      'health-report.md': Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }),
    });

    await runHealthWebhookPost();

    expect(mockFetch).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to read health-report.md')
    );
  });

  it('reads the sidecar beside the file named by the --file option', async () => {
    mockFiles({ 'other.md.json': JSON.stringify(summaryOf()), 'other.md': 'x' });

    await runHealthWebhookPost({ file: 'other.md' });

    expect(vi.mocked(readFileSync)).toHaveBeenCalledWith('other.md.json', 'utf-8');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('exits 1 when the webhook responds with an error status', async () => {
    mockFetch.mockResolvedValue(jsonResponse(500));

    await runHealthWebhookPost();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('500'));
  });

  it('sets allowed_mentions.parse to [] on the POST', async () => {
    mockHealthyFiles(summaryOf({ measuredRef: '@everyone' }));

    await runHealthWebhookPost();

    expect(bodyOf(mockFetch.mock.calls[0]).allowed_mentions).toEqual({ parse: [] });
  });

  it('posts to the webhook with wait=true so Discord confirms persistence', async () => {
    await runHealthWebhookPost();

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).searchParams.get('wait')).toBe('true');
  });

  it('preserves an existing query string when adding wait=true', async () => {
    process.env.DISCORD_AUDIT_WEBHOOK_URL = `${WEBHOOK_URL}?thread_id=42`;

    await runHealthWebhookPost();

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.searchParams.get('thread_id')).toBe('42');
    expect(parsed.searchParams.get('wait')).toBe('true');
  });

  it('exits 1 without fetching when the webhook URL is malformed', async () => {
    process.env.DISCORD_AUDIT_WEBHOOK_URL = 'not-a-url';

    await runHealthWebhookPost();

    expect(mockFetch).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not a valid URL'));
  });

  it('adds thread_id from DISCORD_AUDIT_THREAD_ID and keeps wait=true', async () => {
    process.env.DISCORD_AUDIT_THREAD_ID = SNOWFLAKE;

    await runHealthWebhookPost();

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.searchParams.get('thread_id')).toBe(SNOWFLAKE);
    expect(parsed.searchParams.get('wait')).toBe('true');
  });

  it.each([undefined, ''])('sends no thread_id when DISCORD_AUDIT_THREAD_ID is %j', async value => {
    if (value === undefined) {
      delete process.env.DISCORD_AUDIT_THREAD_ID;
    } else {
      process.env.DISCORD_AUDIT_THREAD_ID = value;
    }

    await runHealthWebhookPost();

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).searchParams.has('thread_id')).toBe(false);
    expect(process.exitCode).toBeUndefined();
  });

  it.each(['abc', '123', '123456789012345678\n', ' 123456789012345678', '123456789012345678 '])(
    'exits 1 without fetching when DISCORD_AUDIT_THREAD_ID is not a snowflake (%j)',
    async value => {
      process.env.DISCORD_AUDIT_THREAD_ID = value;

      await runHealthWebhookPost();

      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not a Discord snowflake'));
    }
  );

  it.each(['1234567890123456', '123456789012345678901'])(
    'exits 1 without fetching when DISCORD_AUDIT_THREAD_ID is just outside the 17-20 digit range (%s)',
    async value => {
      process.env.DISCORD_AUDIT_THREAD_ID = value;

      await runHealthWebhookPost();

      expect(mockFetch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('not a Discord snowflake'));
    }
  );

  it.each(['12345678901234567', '12345678901234567890'])(
    'accepts a snowflake at the 17-20 digit boundary and sends it as thread_id (%s)',
    async value => {
      process.env.DISCORD_AUDIT_THREAD_ID = value;

      await runHealthWebhookPost();

      const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(new URL(url).searchParams.get('thread_id')).toBe(value);
      expect(process.exitCode).toBeUndefined();
    }
  );

  it('lets DISCORD_AUDIT_THREAD_ID override a thread_id already in the webhook URL', async () => {
    const envThreadId = '223456789012345678';
    process.env.DISCORD_AUDIT_WEBHOOK_URL = `${WEBHOOK_URL}?thread_id=111111111111111111`;
    process.env.DISCORD_AUDIT_THREAD_ID = envThreadId;

    await runHealthWebhookPost();

    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).searchParams.getAll('thread_id')).toEqual([envThreadId]);
  });

  it('passes an AbortSignal to fetch so a request can be bounded', async () => {
    await runHealthWebhookPost();

    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
  });

  describe('request timeout', () => {
    // Mirrors REQUEST_TIMEOUT_MS in the module (private there).
    const REQUEST_TIMEOUT_MS = 15_000;

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A fetch that never answers and rejects with the signal's reason when it aborts. */
    function hangUntilAborted(_url: string, init?: RequestInit): Promise<Response> {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }

    it('fails with exit 1 and a failure log when the POST hangs past the timeout', async () => {
      mockFetch.mockImplementation(hangUntilAborted);

      const run = runHealthWebhookPost();
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
      expect(process.exitCode).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await run;

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to post health pointer to Discord')
      );
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    });

    it('gives each 429 retry attempt its own fresh signal', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(429, { 'Retry-After': '1' }));
      mockFetch.mockImplementationOnce(hangUntilAborted);

      const run = runHealthWebhookPost();
      // 1s retry wait, then the second attempt hangs for its own full timeout.
      await vi.advanceTimersByTimeAsync(1000 + REQUEST_TIMEOUT_MS);
      await run;

      const signals = mockFetch.mock.calls.map(call => (call[1] as RequestInit).signal);
      expect(signals).toHaveLength(2);
      expect(signals[0]).not.toBe(signals[1]);
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    });
  });

  /**
   * Fake timers are scoped to this block only: the retry path is the only one
   * that waits, and converting the whole file would put every other case on a
   * mocked clock for no reason.
   */
  describe('429 rate-limit retries', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries once after a 429 and succeeds, leaving the exit code clean', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(429, { 'Retry-After': '0.5' }))
        .mockResolvedValue(jsonResponse(200));

      const run = runHealthWebhookPost();
      await vi.runAllTimersAsync();
      await run;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(bodyOf(mockFetch.mock.calls[0]).content).toBe(bodyOf(mockFetch.mock.calls[1]).content);
      expect(process.exitCode).toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('retries a 429 that carries no Retry-After header, after the default delay', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(429)).mockResolvedValue(jsonResponse(200));

      const run = runHealthWebhookPost();
      // Just short of the 1s default: the retry must not have fired yet.
      await vi.advanceTimersByTimeAsync(999);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await run;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBeUndefined();
    });

    it('gives up after the retry budget and exits 1', async () => {
      mockFetch.mockResolvedValue(jsonResponse(429, { 'Retry-After': '0.1' }));

      const run = runHealthWebhookPost();
      await vi.runAllTimersAsync();
      await run;

      // 1 attempt + 2 retries, then the failure path.
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(process.exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('429'));
    });

    it('falls back to the default delay when Retry-After is non-numeric', async () => {
      // A proxy emitting a garbage value, or a comma-joined duplicate header,
      // must not produce a NaN wait. parseFloat yields NaN, which fails the
      // isFinite guard and takes the same path as an absent header.
      mockFetch
        .mockResolvedValueOnce(jsonResponse(429, { 'Retry-After': 'banana' }))
        .mockResolvedValue(jsonResponse(200));

      const run = runHealthWebhookPost();
      await vi.advanceTimersByTimeAsync(999);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await run;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBeUndefined();
    });

    it('honours Retry-After: 0 as an immediate retry, and a negative one as the default', async () => {
      // The two remaining numeric edges. `0` is finite and not negative, so it
      // passes through as a 0ms wait; a negative value fails the guard and
      // takes the default. Neither should reach setTimeout with NaN.
      mockFetch
        .mockResolvedValueOnce(jsonResponse(429, { 'Retry-After': '0' }))
        .mockResolvedValue(jsonResponse(200));

      const zeroRun = runHealthWebhookPost();
      await vi.advanceTimersByTimeAsync(0);
      await zeroRun;
      expect(mockFetch).toHaveBeenCalledTimes(2);

      mockFetch.mockClear();
      process.exitCode = undefined;
      mockFetch
        .mockResolvedValueOnce(jsonResponse(429, { 'Retry-After': '-5' }))
        .mockResolvedValue(jsonResponse(200));

      const negativeRun = runHealthWebhookPost();
      await vi.advanceTimersByTimeAsync(999);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await negativeRun;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBeUndefined();
    });

    it('clamps an absurd Retry-After so a garbled header cannot hang the run', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(429, { 'Retry-After': '99999' }))
        .mockResolvedValue(jsonResponse(200));

      const run = runHealthWebhookPost();
      // Advancing past the 60s ceiling — but nowhere near 99999s — must be
      // enough for the retry to fire.
      await vi.advanceTimersByTimeAsync(60_000);
      await run;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBeUndefined();
    });

    it('does NOT retry a non-429 error status', async () => {
      mockFetch.mockResolvedValue(jsonResponse(500));

      const run = runHealthWebhookPost();
      await vi.runAllTimersAsync();
      await run;

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    });
  });
});
