import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { GhApiError, ghCall } from './ghCall.js';
import { UsageError } from '../utils/errors.js';
import {
  RUNS_FOR_SHA_DEFAULTS,
  classifyRuns,
  defaultRunsForShaDeps,
  formatRunsOutcome,
  runRunsForSha,
  type RunsForShaDeps,
  type ShaRun,
} from './runsForSha.js';

vi.mock('./ghCall.js', async () => {
  const actual = await vi.importActual<typeof import('./ghCall.js')>('./ghCall.js');
  return { GhApiError: actual.GhApiError, ghCall: vi.fn() };
});

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const MIN = 60_000;

const run = (over: Partial<ShaRun> = {}): ShaRun => ({
  id: 49176027809,
  name: 'Claude Code Review',
  status: 'completed',
  conclusion: 'success',
  head_sha: SHA,
  ...over,
});

const ghCallMock = vi.mocked(ghCall);
const execFileSyncMock = vi.mocked(execFileSync);

describe('classifyRuns', () => {
  it('reports found when the head_sha query returned runs, ignoring the branch', () => {
    const runs = [run()];
    expect(
      classifyRuns({
        sha: SHA,
        shaRuns: runs,
        branchRuns: undefined,
        age: { ms: 2 * MIN, clock: 'push' },
      })
    ).toEqual({ kind: 'found', runs });
  });

  it('reports not-indexed-yet for an empty result on a 2-minute-old push', () => {
    const age = { ms: 2 * MIN, clock: 'push' } as const;
    const outcome = classifyRuns({ sha: SHA, shaRuns: [], branchRuns: [], age });
    expect(outcome).toEqual({ kind: 'not-indexed-yet', age });
  });

  it('reports not-indexed-yet for an old commit that was just pushed (push clock decides)', () => {
    const age = { ms: 30_000, clock: 'push' } as const;
    const outcome = classifyRuns({ sha: SHA, shaRuns: [], branchRuns: [], age });
    expect(outcome).toEqual({ kind: 'not-indexed-yet', age });
  });

  it('reports absent-unconfirmed for an empty result on a 30-minute-old push', () => {
    const age = { ms: 30 * MIN, clock: 'push' } as const;
    const outcome = classifyRuns({ sha: SHA, shaRuns: [], branchRuns: [], age });
    expect(outcome).toEqual({ kind: 'absent-unconfirmed', branchChecked: true, age });
  });

  it('reports index-gap with only the branch runs whose head_sha is this SHA', () => {
    const matching = run({ id: 1 });
    const outcome = classifyRuns({
      sha: SHA,
      shaRuns: [],
      branchRuns: [matching, run({ id: 2, head_sha: OTHER_SHA })],
      age: { ms: 30 * MIN, clock: 'push' },
    });
    expect(outcome).toEqual({ kind: 'index-gap', runs: [matching] });
  });

  it('reports absent-unconfirmed, never not-indexed-yet, when the age is unknown', () => {
    const outcome = classifyRuns({
      sha: SHA,
      shaRuns: [],
      branchRuns: undefined,
      age: undefined,
    });
    expect(outcome).toEqual({ kind: 'absent-unconfirmed', branchChecked: false, age: undefined });
    expect(outcome.kind).not.toBe('not-indexed-yet');
  });
});

describe('formatRunsOutcome', () => {
  const ctx = { sha: SHA, branch: 'develop' };

  it('prints a populated result as the plain list, with no banner', () => {
    const outcome = classifyRuns({
      sha: SHA,
      shaRuns: [run(), run({ id: 7, name: 'CI', status: 'in_progress', conclusion: null })],
      branchRuns: undefined,
      age: { ms: 2 * MIN, clock: 'push' },
    });
    expect(formatRunsOutcome(outcome, ctx)).toEqual([
      `completed success Claude Code Review ${49176027809}`,
      `in_progress - CI 7`,
    ]);
  });

  it('names the not-indexed sentinel and the push clock for a fresh push', () => {
    const lines = formatRunsOutcome(
      { kind: 'not-indexed-yet', age: { ms: 2 * MIN, clock: 'push' } },
      ctx
    ).join('\n');
    expect(lines).toContain('RUNS_NOT_INDEXED_YET');
    expect(lines).toContain('pushed 2 min ago');
    expect(lines).not.toContain('RUNS_ABSENT_UNCONFIRMED');
  });

  it('says the commit clock decided, and that push time was unavailable', () => {
    const lines = formatRunsOutcome(
      { kind: 'not-indexed-yet', age: { ms: 2 * MIN, clock: 'commit' } },
      ctx
    ).join('\n');
    expect(lines).toContain('committed 2 min ago (push time unavailable)');
  });

  it('says the age is unknown, and says to confirm rather than re-query, when no clock dates the SHA', () => {
    const lines = formatRunsOutcome(
      { kind: 'absent-unconfirmed', branchChecked: true, age: undefined },
      ctx
    ).join('\n');
    expect(lines).toContain('RUNS_ABSENT_UNCONFIRMED');
    expect(lines).toContain('age is unknown');
    expect(lines).toContain('re-querying will not settle it');
    expect(lines).toContain('gh pr checks <N>');
    expect(lines).not.toContain('RUNS_NOT_INDEXED_YET');
  });

  it('names the absence sentinel, not the not-indexed caveat, for an old push', () => {
    const lines = formatRunsOutcome(
      { kind: 'absent-unconfirmed', branchChecked: true, age: { ms: 30 * MIN, clock: 'push' } },
      ctx
    ).join('\n');
    expect(lines).toContain('RUNS_ABSENT_UNCONFIRMED');
    expect(lines).toContain('pushed 30 min ago');
    expect(lines).not.toContain('RUNS_NOT_INDEXED_YET');
  });

  it('says the branch was not cross-checked when none was known', () => {
    const lines = formatRunsOutcome(
      { kind: 'absent-unconfirmed', branchChecked: false, age: { ms: 30 * MIN, clock: 'push' } },
      { sha: SHA, branch: undefined }
    ).join('\n');
    expect(lines).toContain('not cross-checked');
  });

  it('states the newest-100 window of the branch cross-check', () => {
    const lines = formatRunsOutcome(
      { kind: 'absent-unconfirmed', branchChecked: true, age: { ms: 30 * MIN, clock: 'push' } },
      ctx
    ).join('\n');
    expect(lines).toContain('newest 100 runs on develop');
  });

  it('never suggests gh run list --branch', () => {
    const all = [
      { kind: 'not-indexed-yet', age: { ms: 1, clock: 'push' } },
      { kind: 'absent-unconfirmed', branchChecked: false, age: { ms: 30 * MIN, clock: 'push' } },
      { kind: 'absent-unconfirmed', branchChecked: true, age: { ms: 30 * MIN, clock: 'push' } },
      { kind: 'absent-unconfirmed', branchChecked: true, age: undefined },
    ] as const;
    for (const outcome of all) {
      expect(formatRunsOutcome(outcome, ctx).join('\n')).not.toContain('gh run list');
    }
  });
});

/**
 * Deps with stubbed git lookups and push age, and the real ghCall-backed
 * fetchers. Nothing here touches git or the network; the default age impl has
 * its own describe below.
 */
function depsWith(over: Partial<RunsForShaDeps>): RunsForShaDeps {
  return {
    headSha: () => SHA,
    headBranch: () => 'develop',
    pushAgeMs: () => ({ ms: 30 * MIN, clock: 'push' }),
    fetchSha: defaultRunsForShaDeps.fetchSha,
    fetchBranch: defaultRunsForShaDeps.fetchBranch,
    ...over,
  };
}

describe('runRunsForSha', () => {
  beforeEach(() => {
    ghCallMock.mockReset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
  });

  it('issues no branch query and reports absent-unconfirmed when HEAD is detached', () => {
    ghCallMock.mockReturnValue('[]');
    const lines: string[] = [];
    runRunsForSha({ sha: SHA }, depsWith({ headBranch: () => 'HEAD' }), line => lines.push(line));
    expect(ghCallMock).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).toContain('RUNS_ABSENT_UNCONFIRMED');
    expect(lines.join('\n')).toContain('not cross-checked');
  });

  it('does not cross-check the branch when --sha is explicit and HEAD is another commit', () => {
    ghCallMock.mockReturnValue('[]');
    const lines: string[] = [];
    runRunsForSha({ sha: SHA }, depsWith({ headSha: () => OTHER_SHA }), line => lines.push(line));
    expect(ghCallMock).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).toContain('not cross-checked');
  });

  it("cross-checks HEAD's branch when --sha is explicit and names HEAD", () => {
    ghCallMock.mockReturnValue('[]');
    runRunsForSha({ sha: SHA }, depsWith({}), () => undefined);
    expect(ghCallMock).toHaveBeenCalledTimes(2);
    expect(ghCallMock.mock.calls[1]?.[0]).toEqual([
      'api',
      'repos/lbds137/tzurot/actions/runs?head_branch=develop&per_page=100',
      '--jq',
      '.workflow_runs',
    ]);
  });

  it('seam: asserts the exact argv of both queries, with encoded sha and branch and no event param', () => {
    ghCallMock.mockReturnValue('[]');
    runRunsForSha({ sha: SHA, branch: 'feature/x' }, depsWith({}), () => undefined);
    const calls = ghCallMock.mock.calls;
    expect(calls).toEqual([
      [
        [
          'api',
          `repos/lbds137/tzurot/actions/runs?head_sha=${SHA}&per_page=100`,
          '--jq',
          '.workflow_runs',
        ],
        RUNS_FOR_SHA_DEFAULTS.FETCH_TIMEOUT_MS,
      ],
      [
        [
          'api',
          'repos/lbds137/tzurot/actions/runs?head_branch=feature%2Fx&per_page=100',
          '--jq',
          '.workflow_runs',
        ],
        RUNS_FOR_SHA_DEFAULTS.FETCH_TIMEOUT_MS,
      ],
    ]);
    expect(JSON.stringify(calls)).not.toContain('event=');
  });

  it('returns index-gap output from the branch query when the head_sha query is empty', () => {
    ghCallMock
      .mockReturnValueOnce('[]')
      .mockReturnValueOnce(JSON.stringify([run({ id: 5 }), run({ id: 6, head_sha: OTHER_SHA })]));
    const lines: string[] = [];
    runRunsForSha({ sha: SHA, branch: 'develop' }, depsWith({}), line => lines.push(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('RUNS_INDEX_GAP');
    expect(lines[1]).toBe('completed success Claude Code Review 5');
  });

  it('does not query the branch when head_sha found runs', () => {
    ghCallMock.mockReturnValueOnce(JSON.stringify([run()]));
    const fetchBranch = vi.fn((): ShaRun[] => []);
    const lines: string[] = [];
    runRunsForSha({ sha: SHA }, depsWith({ fetchBranch }), line => lines.push(line));
    expect(fetchBranch).not.toHaveBeenCalled();
    expect(ghCallMock).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['completed success Claude Code Review 49176027809']);
  });

  it('lowercases an uppercase --sha before it crosses the ghCall seam', () => {
    ghCallMock.mockReturnValue('[]');
    runRunsForSha({ sha: SHA.toUpperCase() }, depsWith({}), () => undefined);
    expect(ghCallMock.mock.calls[0]?.[0]).toEqual([
      'api',
      `repos/lbds137/tzurot/actions/runs?head_sha=${SHA}&per_page=100`,
      '--jq',
      '.workflow_runs',
    ]);
  });

  it('rejects a short SHA with a UsageError before any gh call', () => {
    expect(() => runRunsForSha({ sha: 'abc123' }, depsWith({}), () => undefined)).toThrow(
      UsageError
    );
    expect(ghCallMock).not.toHaveBeenCalled();
  });

  it('prints a GhApiError as a failure with exit code 1', () => {
    ghCallMock.mockImplementation(() => {
      throw new GhApiError('HTTP 500');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runRunsForSha({ sha: SHA }, depsWith({}), () => undefined);
    expect(process.exitCode).toBe(1);
    expect(errors.mock.calls.join('\n')).toContain('HTTP 500');
    errors.mockRestore();
  });

  it('prints a non-array workflow_runs body as a red gh:runs-for-sha line with exit code 1', () => {
    ghCallMock.mockReturnValue('null');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runRunsForSha({ sha: SHA }, depsWith({}), () => undefined);
    expect(process.exitCode).toBe(1);
    expect(errors.mock.calls.join('\n')).toContain('gh:runs-for-sha:');
    expect(errors.mock.calls.join('\n')).toContain('not a run list');
    errors.mockRestore();
  });
});

describe('defaultRunsForShaDeps.pushAgeMs', () => {
  const NOW = new Date('2026-12-14T02:43:08Z');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    ghCallMock.mockReset();
    execFileSyncMock.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the push time from the activity feed for the branch and reports the push clock', () => {
    ghCallMock.mockReturnValue(
      JSON.stringify([
        { after: OTHER_SHA, timestamp: '2026-12-14T02:40:00Z' },
        { after: SHA.toUpperCase(), timestamp: '2026-12-14T02:31:08Z' },
      ])
    );
    const reading = defaultRunsForShaDeps.pushAgeMs(SHA, 'feat/task-780-runs-for-sha');
    expect(reading).toEqual({ ms: 12 * MIN, clock: 'push' });
    expect(ghCallMock).toHaveBeenCalledWith(
      [
        'api',
        'repos/lbds137/tzurot/activity?ref=feat%2Ftask-780-runs-for-sha&per_page=100',
        '--jq',
        '.',
      ],
      RUNS_FOR_SHA_DEFAULTS.FETCH_TIMEOUT_MS
    );
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it('an old commit that was just pushed reads as a push-clock age, not the commit age', () => {
    execFileSyncMock.mockReturnValue(String(Math.floor(NOW.getTime() / 1000) - 12 * 60));
    ghCallMock.mockReturnValue(JSON.stringify([{ after: SHA, timestamp: '2026-12-14T02:42:38Z' }]));
    expect(defaultRunsForShaDeps.pushAgeMs(SHA, 'develop')).toEqual({ ms: 30_000, clock: 'push' });
  });

  it('falls back to the commit clock when the feed has no entry for the SHA', () => {
    ghCallMock.mockReturnValue(
      JSON.stringify([{ after: OTHER_SHA, timestamp: '2026-12-14T02:40:00Z' }])
    );
    execFileSyncMock.mockReturnValue(String(Math.floor(NOW.getTime() / 1000) - 30 * 60));
    expect(defaultRunsForShaDeps.pushAgeMs(SHA, 'develop')).toEqual({
      ms: 30 * MIN,
      clock: 'commit',
    });
  });

  it('falls back to the commit clock when the activity call throws GhApiError', () => {
    ghCallMock.mockImplementation(() => {
      throw new GhApiError('HTTP 404');
    });
    execFileSyncMock.mockReturnValue(String(Math.floor(NOW.getTime() / 1000) - 30 * 60));
    expect(defaultRunsForShaDeps.pushAgeMs(SHA, 'develop')).toEqual({
      ms: 30 * MIN,
      clock: 'commit',
    });
  });

  it('falls back to the commit clock when the activity response is not an array', () => {
    ghCallMock.mockReturnValue('{}');
    execFileSyncMock.mockReturnValue(String(Math.floor(NOW.getTime() / 1000) - 30 * 60));
    expect(defaultRunsForShaDeps.pushAgeMs(SHA, 'develop')).toEqual({
      ms: 30 * MIN,
      clock: 'commit',
    });
  });

  it('skips the activity feed entirely when no branch is known', () => {
    execFileSyncMock.mockReturnValue(String(Math.floor(NOW.getTime() / 1000) - 30 * 60));
    expect(defaultRunsForShaDeps.pushAgeMs(SHA, undefined)).toEqual({
      ms: 30 * MIN,
      clock: 'commit',
    });
    expect(ghCallMock).not.toHaveBeenCalled();
  });

  it('returns undefined for an unknown SHA when neither feed, git nor the commits API has it', () => {
    ghCallMock.mockImplementation(argv => {
      if (argv[1].includes('/activity')) return '[]';
      throw new GhApiError('HTTP 422 No commit found');
    });
    execFileSyncMock.mockImplementation(() => {
      throw new Error('fatal: bad object');
    });
    expect(defaultRunsForShaDeps.pushAgeMs(SHA, 'develop')).toBeUndefined();
  });

  it('falls back to the commits API committer date when the activity feed and local git both miss', () => {
    ghCallMock.mockImplementation(argv => {
      if (argv[1].includes('/activity')) return '[]';
      return '2026-12-14T02:00:00Z\n';
    });
    execFileSyncMock.mockImplementation(() => {
      throw new Error('fatal: bad object');
    });
    expect(defaultRunsForShaDeps.pushAgeMs(SHA, 'develop')).toEqual({
      ms: 43 * MIN + 8_000,
      clock: 'commit',
    });
    expect(ghCallMock).toHaveBeenLastCalledWith(
      ['api', `repos/lbds137/tzurot/commits/${SHA}`, '--jq', '.commit.committer.date'],
      RUNS_FOR_SHA_DEFAULTS.FETCH_TIMEOUT_MS
    );
  });

  it('treats a GhApiError from the commits API as unknown age, not a hard failure', () => {
    ghCallMock.mockImplementation(argv => {
      if (argv[1].includes('/activity')) return '[]';
      throw new GhApiError('HTTP 404');
    });
    execFileSyncMock.mockImplementation(() => {
      throw new Error('fatal: bad object');
    });
    expect(defaultRunsForShaDeps.pushAgeMs(SHA, 'develop')).toBeUndefined();
  });
});

describe('runRunsForSha unknown age and HEAD handling', () => {
  beforeEach(() => {
    ghCallMock.mockReset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
  });

  it('reports absent-unconfirmed, with the age-unknown instruction, when every clock misses', () => {
    ghCallMock.mockReturnValue('[]');
    const lines: string[] = [];
    runRunsForSha(
      { sha: SHA },
      depsWith({ headBranch: () => 'HEAD', pushAgeMs: () => undefined }),
      line => lines.push(line)
    );
    const out = lines.join('\n');
    expect(out).toContain('RUNS_ABSENT_UNCONFIRMED');
    expect(out).toContain('age is unknown');
    expect(out).not.toContain('RUNS_NOT_INDEXED_YET');
  });

  it('explicit --sha with a throwing headSha queries the SHA, skips the branch, and does not throw', () => {
    ghCallMock.mockReturnValue('[]');
    const fetchBranch = vi.fn((): ShaRun[] => []);
    const lines: string[] = [];
    runRunsForSha(
      { sha: SHA },
      depsWith({
        headSha: () => {
          throw new Error('fatal: not a git repository');
        },
        fetchBranch,
      }),
      line => lines.push(line)
    );
    expect(fetchBranch).not.toHaveBeenCalled();
    expect(ghCallMock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
    expect(lines.join('\n')).toContain('not cross-checked');
  });

  it('with no --sha, a failing headSha is a clean UsageError naming the reason, not a raw git error', () => {
    expect(() =>
      runRunsForSha(
        {},
        depsWith({
          headSha: () => {
            throw new Error('Command failed: git rev-parse HEAD\nfatal: not a git repository');
          },
        }),
        () => undefined
      )
    ).toThrow(UsageError);
    expect(() =>
      runRunsForSha(
        {},
        depsWith({
          headSha: () => {
            throw new Error('Command failed: git rev-parse HEAD\nfatal: not a git repository');
          },
        }),
        () => undefined
      )
    ).toThrow(/fatal: not a git repository/);
    expect(ghCallMock).not.toHaveBeenCalled();
  });

  it('with no --sha, a failing headBranch is a clean UsageError naming the reason', () => {
    expect(() =>
      runRunsForSha(
        {},
        depsWith({
          headBranch: () => {
            throw new Error('Command failed: git rev-parse --abbrev-ref HEAD\nfatal: ambiguous');
          },
        }),
        () => undefined
      )
    ).toThrow(/pass --branch explicitly/);
  });

  it('resolves HEAD once: headSha is called exactly once when --sha is defaulted', () => {
    ghCallMock.mockReturnValue('[]');
    const headSha = vi.fn(() => SHA);
    runRunsForSha({}, depsWith({ headSha }), () => undefined);
    expect(headSha).toHaveBeenCalledTimes(1);
  });

  it('resolves HEAD once: headSha is called exactly once when --sha is explicit and matches HEAD', () => {
    ghCallMock.mockReturnValue('[]');
    const headSha = vi.fn(() => SHA);
    runRunsForSha({ sha: SHA }, depsWith({ headSha }), () => undefined);
    expect(headSha).toHaveBeenCalledTimes(1);
  });
});
