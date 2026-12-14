import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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

describe('classifyRuns', () => {
  it('reports found when the head_sha query returned runs, ignoring the branch', () => {
    const runs = [run()];
    expect(
      classifyRuns({ sha: SHA, shaRuns: runs, branchRuns: undefined, commitAgeMs: 2 * MIN })
    ).toEqual({ kind: 'found', runs });
  });

  it('reports not-indexed-yet for an empty result on a 2-minute-old commit', () => {
    const outcome = classifyRuns({
      sha: SHA,
      shaRuns: [],
      branchRuns: [],
      commitAgeMs: 2 * MIN,
    });
    expect(outcome).toEqual({ kind: 'not-indexed-yet', commitAgeMs: 2 * MIN });
  });

  it('reports absent-unconfirmed for an empty result on a 30-minute-old commit', () => {
    const outcome = classifyRuns({
      sha: SHA,
      shaRuns: [],
      branchRuns: [],
      commitAgeMs: 30 * MIN,
    });
    expect(outcome).toEqual({ kind: 'absent-unconfirmed', branchChecked: true });
  });

  it('reports index-gap with only the branch runs whose head_sha is this SHA', () => {
    const matching = run({ id: 1 });
    const outcome = classifyRuns({
      sha: SHA,
      shaRuns: [],
      branchRuns: [matching, run({ id: 2, head_sha: OTHER_SHA })],
      commitAgeMs: 30 * MIN,
    });
    expect(outcome).toEqual({ kind: 'index-gap', runs: [matching] });
  });

  it('reports not-indexed-yet when the commit age is unknown', () => {
    const outcome = classifyRuns({
      sha: SHA,
      shaRuns: [],
      branchRuns: undefined,
      commitAgeMs: undefined,
    });
    expect(outcome).toEqual({ kind: 'not-indexed-yet', commitAgeMs: undefined });
  });
});

describe('formatRunsOutcome', () => {
  const ctx = { sha: SHA, branch: 'develop' };

  it('prints a populated result as the plain list, with no banner', () => {
    const outcome = classifyRuns({
      sha: SHA,
      shaRuns: [run(), run({ id: 7, name: 'CI', status: 'in_progress', conclusion: null })],
      branchRuns: undefined,
      commitAgeMs: 2 * MIN,
    });
    expect(formatRunsOutcome(outcome, ctx)).toEqual([
      `completed success Claude Code Review ${49176027809}`,
      `in_progress - CI 7`,
    ]);
  });

  it('names the not-indexed sentinel, not the absence one, for a fresh commit', () => {
    const lines = formatRunsOutcome({ kind: 'not-indexed-yet', commitAgeMs: 2 * MIN }, ctx).join(
      '\n'
    );
    expect(lines).toContain('RUNS_NOT_INDEXED_YET');
    expect(lines).toContain('2 min old');
    expect(lines).not.toContain('RUNS_ABSENT_UNCONFIRMED');
  });

  it('names the absence sentinel, not the not-indexed caveat, for an old commit', () => {
    const lines = formatRunsOutcome({ kind: 'absent-unconfirmed', branchChecked: true }, ctx).join(
      '\n'
    );
    expect(lines).toContain('RUNS_ABSENT_UNCONFIRMED');
    expect(lines).not.toContain('RUNS_NOT_INDEXED_YET');
  });

  it('says the branch was not cross-checked when none was known', () => {
    const lines = formatRunsOutcome(
      { kind: 'absent-unconfirmed', branchChecked: false },
      { sha: SHA, branch: undefined }
    ).join('\n');
    expect(lines).toContain('not cross-checked');
  });

  it('never suggests gh run list --branch', () => {
    const all = [
      { kind: 'not-indexed-yet', commitAgeMs: 1 },
      { kind: 'absent-unconfirmed', branchChecked: false },
      { kind: 'absent-unconfirmed', branchChecked: true },
    ] as const;
    for (const outcome of all) {
      expect(formatRunsOutcome(outcome, ctx).join('\n')).not.toContain('gh run list');
    }
  });
});

/** Deps with fixed git lookups, the real ghCall-backed fetchers, and a fixed clock. */
function depsWith(over: Partial<RunsForShaDeps>): RunsForShaDeps {
  return { ...defaultRunsForShaDeps, ...over };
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
    runRunsForSha(
      { sha: SHA },
      depsWith({ headBranch: () => 'HEAD', commitAgeMs: () => 30 * MIN }),
      line => lines.push(line)
    );
    expect(ghCallMock).toHaveBeenCalledTimes(1);
    expect(lines.join('\n')).toContain('RUNS_ABSENT_UNCONFIRMED');
    expect(lines.join('\n')).toContain('not cross-checked');
  });

  it('seam: asserts the exact argv of both queries, with encoded sha and branch and no event param', () => {
    ghCallMock.mockReturnValue('[]');
    runRunsForSha(
      { sha: SHA, branch: 'feature/x' },
      depsWith({ commitAgeMs: () => 30 * MIN }),
      () => undefined
    );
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
    runRunsForSha(
      { sha: SHA, branch: 'develop' },
      depsWith({ commitAgeMs: () => 30 * MIN }),
      line => lines.push(line)
    );
    const out = lines.join('\n');
    expect(out).toContain('RUNS_INDEX_GAP');
    expect(out).toContain(`completed success Claude Code Review 5`);
    expect(out).not.toContain(' 6');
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
    runRunsForSha({ sha: SHA }, depsWith({ commitAgeMs: () => 0 }), () => undefined);
    expect(process.exitCode).toBe(1);
    expect(errors.mock.calls.join('\n')).toContain('HTTP 500');
    errors.mockRestore();
  });
});
