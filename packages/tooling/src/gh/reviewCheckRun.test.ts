import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { REVIEW_WORKFLOW } from './ci-gate.js';
import {
  CHECK_RUNS_FETCH_TIMEOUT_MS,
  REVIEW_CHECK_NAME,
  classifyReviewCheckRuns,
  resolveExpiredGrace,
  type ReviewSighting,
} from './reviewCheckRun.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('review identifiers match the workflow file', () => {
  const workflow = parseYaml(
    readFileSync(path.join(repoRoot, '.github/workflows/claude-code-review.yml'), 'utf-8')
  ) as { name?: unknown; jobs?: Record<string, { name?: unknown }> };

  it('pins REVIEW_WORKFLOW to the top-level workflow name', () => {
    expect(workflow.name).toBe(REVIEW_WORKFLOW);
  });

  it('pins REVIEW_CHECK_NAME to the review job key, with no name override', () => {
    expect(workflow.jobs).toHaveProperty(REVIEW_CHECK_NAME);
    expect(workflow.jobs?.[REVIEW_CHECK_NAME]?.name).toBeUndefined();
  });
});

const entry = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'claude-review',
  app: { slug: 'github-actions' },
  status: 'completed',
  conclusion: 'success',
  details_url: 'https://github.com/lbds137/tzurot/actions/runs/49176027809/job/151277637216',
  ...over,
});

describe('classifyReviewCheckRuns', () => {
  it('reports a completed run with its conclusion and run id parsed from details_url', () => {
    expect(classifyReviewCheckRuns([entry()])).toEqual({
      kind: 'completed',
      conclusion: 'success',
      runId: 49176027809,
    });
  });

  it.each(['queued', 'in_progress'])('reports a %s run as in-flight', status => {
    expect(classifyReviewCheckRuns([entry({ status, conclusion: null })])).toEqual({
      kind: 'in-flight',
      status,
      runId: 49176027809,
    });
  });

  it('lets an in-flight rerun outrank an older completed run', () => {
    const sighting = classifyReviewCheckRuns([
      entry({ id: 1 }),
      entry({
        id: 2,
        status: 'in_progress',
        conclusion: null,
        details_url: 'https://github.com/lbds137/tzurot/actions/runs/99/job/100',
      }),
    ]);
    expect(sighting).toEqual({ kind: 'in-flight', status: 'in_progress', runId: 99 });
  });

  it('ignores a same-named check posted by another app', () => {
    const foreign = entry({ app: { slug: 'some-other-app' } });
    expect(classifyReviewCheckRuns([foreign])).toEqual({ kind: 'absent' });
  });

  it('is absent when only other job names exist, or the list is empty', () => {
    expect(classifyReviewCheckRuns([entry({ name: 'lint' })])).toEqual({ kind: 'absent' });
    expect(classifyReviewCheckRuns([])).toEqual({ kind: 'absent' });
  });

  it('leaves runId undefined when details_url is missing or does not match', () => {
    expect(classifyReviewCheckRuns([entry({ details_url: 'https://example.com/x' })])).toEqual({
      kind: 'completed',
      conclusion: 'success',
      runId: undefined,
    });
    expect(classifyReviewCheckRuns([entry({ details_url: undefined })])).toEqual({
      kind: 'completed',
      conclusion: 'success',
      runId: undefined,
    });
  });

  it('reports the highest-id entry when several completed runs exist', () => {
    const sighting = classifyReviewCheckRuns([
      entry({ id: 5, conclusion: 'failure', details_url: '/actions/runs/500/job/1' }),
      entry({ id: 9, conclusion: 'success', details_url: '/actions/runs/900/job/1' }),
      entry({ id: 7, conclusion: 'cancelled', details_url: '/actions/runs/700/job/1' }),
    ]);
    expect(sighting).toEqual({ kind: 'completed', conclusion: 'success', runId: 900 });
  });

  it('ignores non-object junk entries', () => {
    expect(classifyReviewCheckRuns([null, 'x', 3, undefined, entry()])).toEqual({
      kind: 'completed',
      conclusion: 'success',
      runId: 49176027809,
    });
  });
});

describe('fetchReviewCheckRun', () => {
  const SHA = 'a'.repeat(40);

  /** Runs fetchReviewCheckRun against a mocked execFileSync, capturing argv and options. */
  async function fetchWith(
    behaviour: () => string
  ): Promise<{ sighting: ReviewSighting; args: string[][]; opts: Record<string, unknown>[] }> {
    vi.resetModules();
    const args: string[][] = [];
    const opts: Record<string, unknown>[] = [];
    vi.doMock('node:child_process', () => ({
      execFileSync: (_cmd: string, a: string[], o: Record<string, unknown>) => {
        args.push(a);
        opts.push(o);
        return behaviour();
      },
    }));
    const mod = await import('./reviewCheckRun.js');
    const sighting = mod.fetchReviewCheckRun(SHA);
    vi.doUnmock('node:child_process');
    vi.resetModules();
    return { sighting, args, opts };
  }

  it('queries the check-runs endpoint filtered to the review job, bounded by a timeout', async () => {
    const { args, opts } = await fetchWith(() => '[]');
    expect(args).toEqual([
      [
        'api',
        `repos/lbds137/tzurot/commits/${SHA}/check-runs?check_name=claude-review&per_page=100&filter=all`,
        '--jq',
        '.check_runs',
      ],
    ]);
    expect(opts[0].timeout).toBe(CHECK_RUNS_FETCH_TIMEOUT_MS);
  });

  it('classifies the parsed check-runs', async () => {
    const { sighting } = await fetchWith(() => JSON.stringify([entry()]));
    expect(sighting).toEqual({ kind: 'completed', conclusion: 'success', runId: 49176027809 });
  });

  it('does not throw when gh fails: it resolves to an error sighting', async () => {
    const { sighting } = await fetchWith(() => {
      throw new Error('HTTP 500');
    });
    expect(sighting.kind).toBe('error');
    expect(sighting.kind === 'error' && sighting.detail).toContain('HTTP 500');
  });

  it('reports unparseable output as an error sighting', async () => {
    const { sighting } = await fetchWith(() => 'not json');
    expect(sighting).toEqual({ kind: 'error', detail: 'unparseable response: not json' });
  });

  it('reports a non-array body as an error sighting', async () => {
    const { sighting } = await fetchWith(() => '{}');
    expect(sighting).toEqual({ kind: 'error', detail: 'expected an array of check-runs' });
  });
});

describe('resolveExpiredGrace', () => {
  const run = (sighting: ReviewSighting | (() => ReviewSighting)) => {
    const logs: string[] = [];
    const verdict = resolveExpiredGrace(
      typeof sighting === 'function' ? sighting : () => sighting,
      {
        workflowName: 'Claude Code Review',
        graceMinutes: 5,
        log: m => logs.push(m),
      }
    );
    return { verdict, logs };
  };

  it('releases on a completed sighting and names the run', () => {
    const { verdict, logs } = run({ kind: 'completed', conclusion: 'success', runId: 42 });
    expect(verdict).toBe('releasable');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('Releasing on the check-runs view');
    expect(logs[0]).toContain('(success) in run 42');
  });

  it('releases on a completed sighting with no run id and no conclusion', () => {
    const { verdict, logs } = run({ kind: 'completed', conclusion: null, runId: undefined });
    expect(verdict).toBe('releasable');
    expect(logs[0]).toContain('(no conclusion).');
    expect(logs[0]).not.toContain(' in run ');
  });

  it('keeps waiting on an in-flight sighting', () => {
    const { verdict, logs } = run({ kind: 'in-flight', status: 'queued', runId: 7 });
    expect(verdict).toBe('keep-waiting');
    expect(logs[0]).toContain('claude-review queued in run 7; waiting on it.');
  });

  it('is review-missing when both sources show nothing, and says so', () => {
    const { verdict, logs } = run({ kind: 'absent' });
    expect(verdict).toBe('review-missing');
    expect(logs[0]).toContain('no "Claude Code Review" run');
    expect(logs[0]).toContain('check-runs view');
    expect(logs[0]).toContain('5m');
  });

  it('is review-missing with the detail when the cross-check errored', () => {
    const { verdict, logs } = run({ kind: 'error', detail: 'HTTP 502' });
    expect(verdict).toBe('review-missing');
    expect(logs[0]).toContain('HTTP 502');
    expect(logs[0]).toContain('gh pr checks');
  });

  it('folds a throwing cross-check into an error sighting', () => {
    const { verdict, logs } = run(() => {
      throw new Error('boom');
    });
    expect(verdict).toBe('review-missing');
    expect(logs[0]).toContain('boom');
  });
});
