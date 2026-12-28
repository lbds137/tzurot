import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

const mockedExec = vi.mocked(execFileSync);

// Import AFTER mock so the module binding captures the vi.mock version.
import {
  discoverPrevTag,
  tagTimestamp,
  listMergedPrsSince,
  listRangeChangedFiles,
  listTrackedVersionedPackageJsonPaths,
} from './github-prs.js';

describe('discoverPrevTag', () => {
  beforeEach(() => vi.clearAllMocks());

  it("invokes `git describe --tags --abbrev=0 --match 'v[0-9]*'` and trims the result", () => {
    mockedExec.mockReturnValueOnce('v3.0.0-beta.103\n');
    expect(discoverPrevTag()).toBe('v3.0.0-beta.103');
    expect(mockedExec).toHaveBeenCalledWith(
      'git',
      ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'],
      expect.objectContaining({ encoding: 'utf-8' })
    );
  });

  it('throws a user-facing error when `git describe` fails (no tags exist)', () => {
    mockedExec.mockImplementationOnce(() => {
      throw new Error('fatal: No names found, cannot describe anything.');
    });
    // Single assertion so `mockImplementationOnce` isn't consumed twice —
    // the `/s` flag lets `.` span the newline between clauses.
    expect(() => discoverPrevTag()).toThrow(/Could not discover a previous tag.*--from <tag>/s);
  });
});

describe('tagTimestamp', () => {
  beforeEach(() => vi.clearAllMocks());

  it('invokes `git for-each-ref` with creatordate and trims the result', () => {
    // creatordate handles both annotated (tagger date) and lightweight
    // (committer date) tags, avoiding the author-date bug where PRs merged
    // between commit-authored-time and tag-creation-time get missed.
    mockedExec.mockReturnValueOnce('2026-04-22T10:00:00-04:00\n');
    expect(tagTimestamp('v3.0.0-beta.103')).toBe('2026-04-22T10:00:00-04:00');
    expect(mockedExec).toHaveBeenCalledWith(
      'git',
      ['for-each-ref', '--format=%(creatordate:iso-strict)', 'refs/tags/v3.0.0-beta.103'],
      expect.objectContaining({ encoding: 'utf-8' })
    );
  });

  it('throws a user-facing error when git exits non-zero (rare)', () => {
    // Defensive path — in practice for-each-ref exits 0 even on missing
    // tags, but guard against environmental failures (missing binary, etc.).
    mockedExec.mockImplementationOnce(() => {
      throw new Error('git: command not found');
    });
    expect(() => tagTimestamp('v99.99.99')).toThrow(
      /Could not resolve timestamp for tag 'v99.99.99'/
    );
  });

  it('throws a user-facing error when the tag does not exist (empty stdout)', () => {
    // This is what the real `git for-each-ref refs/tags/<missing>` does:
    // exits 0, prints nothing. Without the empty-string guard, the caller
    // would get `""` back and feed it into `gh pr list --search merged:>`
    // which corrupts the downstream query.
    mockedExec.mockReturnValueOnce('\n');
    expect(() => tagTimestamp('v99.99.99')).toThrow(
      /Could not resolve timestamp for tag 'v99.99.99'/
    );
  });
});

describe('listMergedPrsSince', () => {
  beforeEach(() => vi.clearAllMocks());

  it('invokes `gh pr list` with the expected search + json flags', () => {
    mockedExec.mockReturnValueOnce(
      JSON.stringify([
        {
          number: 870,
          title: 'feat(api): X',
          mergedAt: '2026-04-22T12:00:00Z',
          files: [{ path: 'services/api-gateway/src/index.ts', additions: 1, deletions: 0 }],
        },
        { number: 869, title: 'feat(ai): Y', mergedAt: '2026-04-22T11:00:00Z', files: [] },
      ])
    );

    const prs = listMergedPrsSince('2026-04-21T00:00:00Z');

    expect(mockedExec).toHaveBeenCalledWith(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'merged',
        '--base',
        'develop',
        '--search',
        'merged:>2026-04-21T00:00:00Z',
        '--limit',
        '200',
        '--json',
        'number,title,mergedAt,files',
      ],
      expect.objectContaining({ encoding: 'utf-8' })
    );

    // Sorted chronologically — the earlier mergedAt comes first even though
    // it was second in the raw response.
    expect(prs.map(p => p.number)).toEqual([869, 870]);

    // `files` is flattened from `{path, additions, deletions}` objects to
    // bare path strings — the shape `release:range` classification consumes.
    expect(prs.find(p => p.number === 870)?.files).toEqual(['services/api-gateway/src/index.ts']);
  });

  it('returns an empty array when gh returns no PRs', () => {
    mockedExec.mockReturnValueOnce('[]');
    expect(listMergedPrsSince('2026-04-22T00:00:00Z')).toEqual([]);
  });

  it('uses a custom base branch when the `base` arg is provided', () => {
    // Default is `develop`; overriding to e.g. `main` should reach the
    // underlying gh invocation as the `--base` value.
    mockedExec.mockReturnValueOnce('[]');
    listMergedPrsSince('2026-04-21T00:00:00Z', 'main');
    expect(mockedExec).toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['--base', 'main']),
      expect.anything()
    );
  });

  it('throws a user-facing error when gh is missing / unauthenticated', () => {
    mockedExec.mockImplementationOnce(() => {
      throw new Error('command not found: gh');
    });
    expect(() => listMergedPrsSince('2026-04-21T00:00:00Z')).toThrow(/gh auth status/);
  });

  it('throws a user-facing error when gh returns non-JSON (parse failure)', () => {
    // gh can exit 0 while writing a plaintext error to stdout — the JSON.parse
    // failure must surface a useful message, not a raw SyntaxError.
    mockedExec.mockReturnValueOnce('error: graphql request failed\n');
    expect(() => listMergedPrsSince('2026-04-21T00:00:00Z')).toThrow(
      /Failed to parse.*output as JSON/
    );
  });

  it('truncates overly long non-JSON responses in the parse error', () => {
    const longResponse = 'x'.repeat(500);
    mockedExec.mockReturnValueOnce(longResponse);
    expect(() => listMergedPrsSince('2026-04-21T00:00:00Z')).toThrow(/…$/);
  });

  it('throws a user-facing error when gh returns valid JSON that is not an array', () => {
    // Transient GraphQL failures can produce `{"errors": [...]}` — valid
    // JSON but not the array shape we need. The `as MergedPr[]` cast
    // would otherwise let this through and `.sort()` would throw an
    // unhelpful TypeError downstream.
    mockedExec.mockReturnValueOnce('{"errors": [{"message": "GraphQL error"}]}');
    expect(() => listMergedPrsSince('2026-04-21T00:00:00Z')).toThrow(
      /Expected a JSON array.*got object/
    );
  });
});

describe('normalizeGhPr — absent files key', () => {
  beforeEach(() => vi.clearAllMocks());

  it('survives a gh response that omits files entirely, leaving files undefined', () => {
    // Distinct from `files: []`: an omitted key exercises the `raw.files?.map`
    // optional chain, and `undefined` is what makes classifyPr fail toward
    // runtime. A `[]` fixture cannot reach that branch.
    mockedExec.mockReturnValueOnce(
      JSON.stringify([{ number: 1, title: 'feat: x', mergedAt: '2026-04-22T12:00:00Z' }])
    );
    const [pr] = listMergedPrsSince('2026-04-22T10:00:00Z', 'develop');
    expect(pr.files).toBeUndefined();
  });
});

describe('listRangeChangedFiles', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists the changed files in the two-dot range diff', () => {
    mockedExec.mockReturnValueOnce('').mockReturnValueOnce('a.ts\0b.ts\0c.ts\0');
    expect(listRangeChangedFiles('v3.0.0-beta.103', 'develop')).toEqual(['a.ts', 'b.ts', 'c.ts']);
    // Fetch first, then diff origin/<base> — NOT the local branch. A stale
    // local ref would resolve and under-report instead of degrading.
    expect(mockedExec).toHaveBeenNthCalledWith(
      1,
      'git',
      ['fetch', 'origin', '+refs/heads/develop:refs/remotes/origin/develop'],
      expect.objectContaining({ stdio: expect.anything() })
    );
    expect(mockedExec).toHaveBeenNthCalledWith(
      2,
      'git',
      ['diff', '--name-only', '-z', 'v3.0.0-beta.103..origin/develop'],
      expect.objectContaining({ encoding: 'utf-8' })
    );
  });

  it('returns an empty array for an empty diff rather than a one-element empty string', () => {
    mockedExec.mockReturnValueOnce('').mockReturnValueOnce('');
    expect(listRangeChangedFiles('v3.0.0-beta.103', 'develop')).toEqual([]);
  });

  it('returns a single-element array for a single-file diff — the guard must not over-reach', () => {
    mockedExec.mockReturnValueOnce('').mockReturnValueOnce('only.ts\0');
    expect(listRangeChangedFiles('v3.0.0-beta.103', 'develop')).toEqual(['only.ts']);
  });

  it('parses NUL-delimited non-ASCII and space-bearing paths without quoting or trimming', () => {
    mockedExec.mockReturnValueOnce('').mockReturnValueOnce('docs/café notes.md\0a.ts\0');
    expect(listRangeChangedFiles('v3.0.0-beta.103', 'develop')).toEqual([
      'docs/café notes.md',
      'a.ts',
    ]);
  });

  it('never diffs the bare local branch — a stale local ref under-reports silently', () => {
    // The failure this guards: `fromTag..develop` resolves against a stale
    // local checkout, so git SUCCEEDS and returns a too-short list. Every
    // other failure mode here degrades to undefined and says so; this one
    // would read as a comfortable pass. Asserting the absence of the local
    // form is the only way to catch a revert to it.
    mockedExec.mockReturnValueOnce('').mockReturnValueOnce('a.ts\0');
    listRangeChangedFiles('v3.0.0-beta.103', 'develop');
    const diffArgs = mockedExec.mock.calls
      .map(call => call[1])
      .filter((args): args is string[] => Array.isArray(args) && args[0] === 'diff');
    expect(diffArgs).toHaveLength(1);
    expect(diffArgs[0]).not.toContain('v3.0.0-beta.103..develop');
    expect(diffArgs[0]).toContain('v3.0.0-beta.103..origin/develop');
  });

  it('bounds both git calls with a timeout so a stalled fetch cannot hang the report', () => {
    // A clean network failure already degrades to undefined. This guards the
    // STALL: without a timeout the fetch blocks forever and the operator
    // cannot tell "still fetching" from "hung" — the same indistinguishable
    // state the whole advisory exists to avoid.
    mockedExec.mockReturnValueOnce('').mockReturnValueOnce('a.ts\0');
    listRangeChangedFiles('v3.0.0-beta.103', 'develop');
    for (const call of mockedExec.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ timeout: expect.any(Number) }));
    }
  });

  it('returns undefined when the fetch itself fails, rather than diffing a stale ref', () => {
    mockedExec.mockImplementationOnce(() => {
      throw new Error('fatal: unable to access remote');
    });
    expect(listRangeChangedFiles('v3.0.0-beta.103', 'develop')).toBeUndefined();
  });

  it('returns undefined when the DIFF fails after a successful fetch', () => {
    // Distinct from the fetch-failure case above, and the distinction is the
    // point: mockImplementationOnce intercepts the NEXT call, so without the
    // leading mockReturnValueOnce this would throw on the fetch and silently
    // duplicate that test. Missing tag / shallow clone / bad revision all
    // surface here, at the diff, and are only covered if the fetch succeeds
    // first. Splitting the shared try/catch would break this and not the
    // other.
    mockedExec.mockReturnValueOnce('').mockImplementationOnce(() => {
      throw new Error("fatal: bad revision 'v9.9.9..origin/develop'");
    });
    expect(listRangeChangedFiles('v9.9.9', 'develop')).toBeUndefined();
    expect(mockedExec).toHaveBeenCalledTimes(2);
  });

  describe('leading-dash hardening', () => {
    // `git diff`'s `--` separator marks the start of PATHS, so it must come
    // AFTER the revision argument and structurally cannot shield a
    // dash-prefixed revision. Rejecting outright is the only guard that
    // works — pinned here so a future "just add `--`" fix regresses loudly.
    it('rejects a leading-dash fromTag without ever calling git', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(listRangeChangedFiles('-badtag', 'develop')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('-badtag'));
      expect(mockedExec).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('rejects a leading-dash base without ever calling git', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(listRangeChangedFiles('v3.0.0-beta.103', '-badbase')).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('-badbase'));
      expect(mockedExec).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('still returns changed file paths for ordinary, non-dash-prefixed values', () => {
      // Regression guard: the leading-dash check must not over-reach and
      // reject legitimate tag/base values.
      mockedExec.mockReturnValueOnce('').mockReturnValueOnce('a.ts\0b.ts\0');
      expect(listRangeChangedFiles('v3.0.0-beta.103', 'develop')).toEqual(['a.ts', 'b.ts']);
    });
  });
});

describe('listTrackedVersionedPackageJsonPaths', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads tracked non-excluded package.json manifests from origin/<base> via git ls-tree and git show', () => {
    const trackedTree = [
      'README.md',
      'services/api-gateway/package.json',
      'package.json',
      'packages/tooling/package.json',
      'packages/tooling/src/index.ts',
      'tzurot-legacy/package.json',
      '.claude/worktrees/agent-x/package.json',
      'packages/tooling/node_modules/foo/package.json',
      'dist/package.json',
    ].join('\0');

    mockedExec
      .mockReturnValueOnce(`${trackedTree}\0`)
      .mockReturnValueOnce(JSON.stringify({ name: 'api-gateway', version: '3.0.0' }))
      .mockReturnValueOnce(JSON.stringify({ name: 'root', version: '3.0.0' }))
      .mockReturnValueOnce(JSON.stringify({ name: 'tooling', version: '3.0.0' }));

    const result = listTrackedVersionedPackageJsonPaths('develop');

    expect(result).toEqual([
      'package.json',
      'packages/tooling/package.json',
      'services/api-gateway/package.json',
    ]);
    expect(mockedExec).toHaveBeenCalledTimes(4);
    expect(mockedExec).toHaveBeenNthCalledWith(
      1,
      'git',
      ['ls-tree', '-r', '-z', '--name-only', 'origin/develop'],
      expect.objectContaining({ encoding: 'utf-8', timeout: expect.any(Number) })
    );
    expect(mockedExec).toHaveBeenNthCalledWith(
      2,
      'git',
      ['show', 'origin/develop:services/api-gateway/package.json'],
      expect.objectContaining({ encoding: 'utf-8', timeout: expect.any(Number) })
    );
    expect(mockedExec).toHaveBeenNthCalledWith(
      3,
      'git',
      ['show', 'origin/develop:package.json'],
      expect.objectContaining({ encoding: 'utf-8', timeout: expect.any(Number) })
    );
    expect(mockedExec).toHaveBeenNthCalledWith(
      4,
      'git',
      ['show', 'origin/develop:packages/tooling/package.json'],
      expect.objectContaining({ encoding: 'utf-8', timeout: expect.any(Number) })
    );
  });

  it('skips missing, empty, numeric, null versions and malformed JSON without aborting remaining manifests', () => {
    const trackedTree = [
      'services/valid/package.json',
      'packages/missing/package.json',
      'packages/empty/package.json',
      'packages/numeric/package.json',
      'packages/null-root/package.json',
      'packages/malformed/package.json',
      'package.json',
    ].join('\0');

    mockedExec
      .mockReturnValueOnce(`${trackedTree}\0`)
      .mockReturnValueOnce(JSON.stringify({ version: '1.0.0' }))
      .mockReturnValueOnce(JSON.stringify({ name: 'no-version' }))
      .mockReturnValueOnce(JSON.stringify({ version: '' }))
      .mockReturnValueOnce(JSON.stringify({ version: 123 }))
      .mockReturnValueOnce('null')
      .mockReturnValueOnce('{not valid json')
      .mockReturnValueOnce(JSON.stringify({ version: '1.0.0' }));

    expect(listTrackedVersionedPackageJsonPaths('main')).toEqual([
      'package.json',
      'services/valid/package.json',
    ]);
  });

  it('handles NUL-delimited non-ASCII and space-bearing package.json paths', () => {
    mockedExec
      .mockReturnValueOnce('docs/café notes.md\0packages/café pkg/package.json\0')
      .mockReturnValueOnce(JSON.stringify({ version: '1.0.0' }));

    expect(listTrackedVersionedPackageJsonPaths('develop')).toEqual([
      'packages/café pkg/package.json',
    ]);
  });

  it('returns an empty array when git ls-tree output is empty', () => {
    mockedExec.mockReturnValueOnce('');
    expect(listTrackedVersionedPackageJsonPaths('develop')).toEqual([]);
    expect(mockedExec).toHaveBeenCalledTimes(1);
  });

  it('rejects a leading-dash base with console.warn without calling git', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(listTrackedVersionedPackageJsonPaths('-badbase')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('-badbase'));
    expect(mockedExec).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('returns undefined when git ls-tree throws', () => {
    mockedExec.mockImplementationOnce(() => {
      throw new Error('fatal: Not a valid object name origin/develop');
    });
    expect(listTrackedVersionedPackageJsonPaths('develop')).toBeUndefined();
  });

  it('returns undefined when git show throws', () => {
    mockedExec.mockReturnValueOnce('package.json\0').mockImplementationOnce(() => {
      throw new Error('fatal: git show timed out');
    });
    expect(listTrackedVersionedPackageJsonPaths('develop')).toBeUndefined();
    expect(mockedExec).toHaveBeenCalledTimes(2);
  });

  it('bounds every git ls-tree and git show call with a numeric timeout', () => {
    mockedExec
      .mockReturnValueOnce('package.json\0packages/tooling/package.json\0')
      .mockReturnValueOnce(JSON.stringify({ version: '1.0.0' }))
      .mockReturnValueOnce(JSON.stringify({ version: '1.0.0' }));

    listTrackedVersionedPackageJsonPaths('develop');

    expect(mockedExec).toHaveBeenCalledTimes(3);
    for (const call of mockedExec.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ timeout: expect.any(Number) }));
    }
  });
});

describe('every execFileSync call in this module carries a timeout', () => {
  beforeEach(() => vi.clearAllMocks());

  it('drives every exported function, then asserts every recorded call has a numeric timeout', () => {
    mockedExec.mockReturnValueOnce('v3.0.0-beta.103\n');
    discoverPrevTag();

    mockedExec.mockReturnValueOnce('2026-04-22T10:00:00-04:00\n');
    tagTimestamp('v3.0.0-beta.103');

    // The one network call in the module (a GitHub search API query) — the
    // task's actual acceptance criterion, asserted again individually below.
    mockedExec.mockReturnValueOnce('[]');
    listMergedPrsSince('2026-04-21T00:00:00Z');

    mockedExec.mockReturnValueOnce('').mockReturnValueOnce('a.ts\0');
    listRangeChangedFiles('v3.0.0-beta.103', 'develop');

    mockedExec
      .mockReturnValueOnce('package.json\0')
      .mockReturnValueOnce(JSON.stringify({ version: '1.0.0' }));
    listTrackedVersionedPackageJsonPaths('develop');

    expect(mockedExec.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockedExec.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ timeout: expect.any(Number) }));
    }

    const ghCall = mockedExec.mock.calls.find(c => c[0] === 'gh');
    expect(ghCall).toBeDefined();
    expect(ghCall?.[2]).toEqual(expect.objectContaining({ timeout: expect.any(Number) }));
  });
});
