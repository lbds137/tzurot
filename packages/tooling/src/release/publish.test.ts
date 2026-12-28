import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));
vi.mock('node:fs', () => ({ existsSync: vi.fn(() => true), readFileSync: vi.fn(() => '') }));

const mockedExec = vi.mocked(execFileSync);
const mockedExists = vi.mocked(existsSync);
const mockedRead = vi.mocked(readFileSync);

// Import AFTER the mocks so the module bindings capture the mocked versions.
import {
  isPrereleaseVersion,
  toTag,
  findPreviousReleaseTag,
  publishRelease,
  assertNotesFinalized,
  assertNoUnapprovedBroadcast,
} from './publish.js';
import {
  BREAKING_CHANGES_DRAFT_COMMENT,
  BREAKING_CHANGES_DRAFT_COMMENT_PREFIX,
} from './notes-format.js';

describe('assertNotesFinalized', () => {
  it('accepts a finalized compare trailer matching the tag', () => {
    const notes = 'blah\n**Full Changelog**: https://x/compare/v3.0.0-beta.170...v3.0.0-beta.171';
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).not.toThrow();
  });

  it('accepts notes with no compare trailer at all (hand-written)', () => {
    expect(() => assertNotesFinalized('### Features\n- x', 'v3.0.0-beta.171')).not.toThrow();
  });

  it('rejects the unreplaced ...HEAD draft placeholder', () => {
    const notes = '**Full Changelog**: https://x/compare/v3.0.0-beta.170...HEAD';
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).toThrow(/HEAD.*placeholder/s);
  });

  it('rejects a stale notes file naming the previous tag', () => {
    const notes = '**Full Changelog**: https://x/compare/v3.0.0-beta.169...v3.0.0-beta.170';
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).toThrow(/stale/);
  });

  it('tolerates trailing markdown/whitespace after the tag', () => {
    const notes = '**Full Changelog**: https://x/compare/v3.0.0-beta.170...v3.0.0-beta.171\n';
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).not.toThrow();
  });

  it('ignores a decoy /compare/ link in prose and validates only the trailer line', () => {
    // A body citing an upstream changelog diff must not be matched instead of
    // the real "Full Changelog" trailer (which would false-reject).
    const notes =
      '### Improvements\n' +
      '- bumped dep (see https://github.com/up/stream/compare/v1.0.0...v2.0.0)\n\n' +
      '**Full Changelog**: https://x/compare/v3.0.0-beta.170...v3.0.0-beta.171';
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).not.toThrow();
  });

  it('rejects notes containing BREAKING_CHANGES_DRAFT_COMMENT even without a /compare/ trailer', () => {
    const notes = `### Breaking Changes\n\n${BREAKING_CHANGES_DRAFT_COMMENT}\n\n- **api:** remove old route (#1)\n`;
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).toThrow(
      /draft "Breaking Changes" HTML warning comment/
    );
  });

  it('rejects notes containing a partially edited or line-wrapped Breaking Changes draft comment prefix', () => {
    const notes = `### Breaking Changes\n\n${BREAKING_CHANGES_DRAFT_COMMENT_PREFIX} is for\nUSER-FACING breaks only. -->\n`;
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).toThrow(
      /draft "Breaking Changes" HTML warning comment/
    );
  });

  it('rejects notes with a line wrap inside the draft comment prefix', () => {
    const notes = '### Breaking Changes\n\n<!-- WARNING:\nBreaking\nChanges is for users. -->\n';
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).toThrow(
      /draft "Breaking Changes" HTML warning comment/
    );
  });

  it('rejects notes with a partially deleted draft comment leaving only the closing tail', () => {
    const notes = '### Breaking Changes\n\nDelete this before publishing. -->\n';
    expect(() => assertNotesFinalized(notes, 'v3.0.0-beta.171')).toThrow(
      /draft "Breaking Changes" HTML warning comment/
    );
  });
});

describe('assertNoUnapprovedBroadcast', () => {
  const beta249Body =
    '### Breaking Changes\n\n- **prisma:** rename x (#1)\n\n### Features\n- y\n\n**Full Changelog**: https://x/compare/v1...v2';

  it('throws on a beta.249-shaped body when broadcastAll is false', () => {
    expect(() => assertNoUnapprovedBroadcast(beta249Body, false)).toThrow(
      /Breaking Changes.*USER-FACING.*Database Migrations.*--broadcast-all/s
    );
  });

  it('does not throw on the same body when broadcastAll is true', () => {
    expect(() => assertNoUnapprovedBroadcast(beta249Body, true)).not.toThrow();
  });

  it('does not throw when the Breaking Changes heading has only blank lines before the next heading', () => {
    const notes = '### Breaking Changes\n\n   \n### Features\n- y';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).not.toThrow();
  });

  it('throws on a lowercase ### breaking changes heading', () => {
    const notes = '### breaking changes\n- lower (#1)';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).toThrow(/--broadcast-all/);
  });

  it('does not throw for notes with only Features/Bug Fixes', () => {
    const notes = '### Features\n- feat (#1)\n\n### Bug Fixes\n- fix (#2)';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).not.toThrow();
  });

  it('does not throw when the Breaking Changes heading is followed only by the Full Changelog trailer', () => {
    const notes = '### Breaking Changes\n\n**Full Changelog**: https://x/compare/v1...v2';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).not.toThrow();
  });

  it('throws on CRLF line endings', () => {
    const notes = '### Breaking Changes\r\n\r\n- x (#1)\r\n';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).toThrow(/--broadcast-all/);
  });

  it('throws when the heading uses a tab and trailing spaces', () => {
    const notes = '###\tBreaking Changes   \n- x\n';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).toThrow(/--broadcast-all/);
  });

  it('throws when the first Breaking Changes heading is empty and a second one is populated', () => {
    const notes = '### Breaking Changes\n\n### Features\n- y\n\n### Breaking Changes\n- x (#1)\n';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).toThrow(/--broadcast-all/);
  });

  it('counts an H4 line inside a Breaking Changes section as content and throws', () => {
    const notes = '### Breaking Changes\n#### Sub\n';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).toThrow(/--broadcast-all/);
  });

  it('does not throw on an H2 Breaking Changes heading', () => {
    const notes = '## Breaking Changes\n- x\n';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).not.toThrow();
  });

  it('does not throw on Breaking-Changes-like text in the preamble before any H3', () => {
    const notes = 'Breaking Changes: none\n\n### Features\n- y\n';
    expect(() => assertNoUnapprovedBroadcast(notes, false)).not.toThrow();
  });

  it('throws when Breaking Changes contains only the unremoved draft HTML comment (mirrors releaseNotes.ts non-blank check)', () => {
    const notes = `### Breaking Changes\n\n${BREAKING_CHANGES_DRAFT_COMMENT}\n\n### Features\n- y\n`;
    expect(() => assertNoUnapprovedBroadcast(notes, false)).toThrow(/--broadcast-all/);
  });
});

describe('isPrereleaseVersion', () => {
  it.each([
    ['3.0.0-beta.155', true],
    ['v3.0.0-beta.155', true],
    ['3.0.0-alpha.2', true],
    ['3.0.0-rc.1', true],
    ['v3.1.0-rc.10', true],
    ['3.0.0', false],
    ['v3.0.0', false],
    ['3.2.1', false],
  ])('%s → prerelease=%s', (version, expected) => {
    expect(isPrereleaseVersion(version)).toBe(expected);
  });
});

describe('toTag', () => {
  it('adds a v prefix only when missing', () => {
    expect(toTag('3.0.0-beta.1')).toBe('v3.0.0-beta.1');
    expect(toTag('v3.0.0-beta.1')).toBe('v3.0.0-beta.1');
  });
});

describe('findPreviousReleaseTag', () => {
  it('returns the most recent GitHub release tag excluding the current one', () => {
    // gh release list --json tagName --jq '.[].tagName' → newest first.
    mockedExec.mockReturnValue('v3.0.0-beta.155\nv3.0.0-beta.154\nv3.0.0-beta.153\n' as never);
    expect(findPreviousReleaseTag('v3.0.0-beta.155')).toBe('v3.0.0-beta.154');
  });

  it('returns null when the current tag is the only release', () => {
    mockedExec.mockReturnValue('v3.0.0-beta.155\n' as never);
    expect(findPreviousReleaseTag('v3.0.0-beta.155')).toBeNull();
  });
});

describe('publishRelease', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExists.mockReturnValue(true);
    // Default: notes with no compare trailer, so the finalize guard no-ops for
    // the publish-flow tests that aren't about it (assertNotesFinalized has its
    // own dedicated cases above).
    mockedRead.mockReturnValue('### Features\n- something' as never);
  });

  /** Collect the (cmd, args) of every non-dry-run exec call. */
  function calls(): { cmd: string; args: string[] }[] {
    return mockedExec.mock.calls.map(c => ({ cmd: c[0] as string, args: c[1] as string[] }));
  }

  function stubTagAbsentThenReleaseList(releaseList: string): void {
    mockedExec.mockImplementation(((_cmd: string, args: readonly string[]) => {
      // ls-remote --exit-code (remoteTagExists) → throw (not on remote yet)
      if (args[0] === 'ls-remote') {
        throw new Error('not on remote');
      }
      // gh release view (releaseExists) → throw (release not created yet)
      if (args[0] === 'release' && args[1] === 'view') {
        throw new Error('release not found');
      }
      // rev-parse --verify (localTagExists) → throw (no local tag yet)
      if (args[0] === 'rev-parse') {
        throw new Error('unknown revision');
      }
      // gh release list → the newest-first tag list for findPreviousReleaseTag
      if (args[0] === 'release' && args[1] === 'list') {
        return releaseList as never;
      }
      return '' as never;
    }) as unknown as typeof execFileSync);
  }

  it('a beta release creates the release as --latest AND demotes the previous tag to prerelease', () => {
    stubTagAbsentThenReleaseList('v3.0.0-beta.155\nv3.0.0-beta.154\n');

    publishRelease('3.0.0-beta.155', { notesFile: '/tmp/notes.md' });

    const ghCreate = calls().find(c => c.cmd === 'gh' && c.args[1] === 'create');
    expect(ghCreate?.args).toContain('--latest');
    expect(ghCreate?.args).not.toContain('--prerelease');

    // The channel invariant: the immediately-previous beta gets demoted.
    const ghEdit = calls().find(c => c.cmd === 'gh' && c.args[1] === 'edit');
    expect(ghEdit?.args).toEqual(['release', 'edit', 'v3.0.0-beta.154', '--prerelease']);
  });

  it('a STABLE release whose previous release is STABLE does NOT demote the previous tag', () => {
    stubTagAbsentThenReleaseList('v3.1.0\nv3.0.0\n');

    publishRelease('3.1.0', { notesFile: '/tmp/notes.md' });

    const ghCreate = calls().find(c => c.cmd === 'gh' && c.args[1] === 'create');
    expect(ghCreate?.args).toContain('--latest');

    const ghEdit = calls().find(c => c.cmd === 'gh' && c.args[1] === 'edit');
    expect(ghEdit).toBeUndefined();
  });

  it('a STABLE release whose previous release is a PRERELEASE demotes the previous prerelease', () => {
    stubTagAbsentThenReleaseList('v3.0.0\nv3.0.0-beta.155\n');

    publishRelease('3.0.0', { notesFile: '/tmp/notes.md' });

    const ghCreate = calls().find(c => c.cmd === 'gh' && c.args[1] === 'create');
    expect(ghCreate?.args).toContain('--latest');

    const ghEdit = calls().find(c => c.cmd === 'gh' && c.args[1] === 'edit');
    expect(ghEdit?.args).toEqual(['release', 'edit', 'v3.0.0-beta.155', '--prerelease']);
  });

  it('a prerelease whose PREVIOUS release is stable GA does NOT demote the stable one', () => {
    // Publishing 3.1.0-beta.1 right after shipping 3.0.0 GA: the previous
    // release is stable and must stay stable, even though the current version
    // is a prerelease. Guards the demote target's shape, not just the current.
    stubTagAbsentThenReleaseList('v3.1.0-beta.1\nv3.0.0\nv3.0.0-beta.155\n');

    publishRelease('3.1.0-beta.1', { notesFile: '/tmp/notes.md' });

    // Previous release (v3.0.0) is stable → no demote.
    const ghEdit = calls().find(c => c.cmd === 'gh' && c.args[1] === 'edit');
    expect(ghEdit).toBeUndefined();
  });

  it('reuses a tag already on the remote — no tag -a, no push', () => {
    mockedExec.mockImplementation(((_cmd: string, args: readonly string[]) => {
      if (args[0] === 'ls-remote') return '' as never; // already on remote
      if (args[0] === 'release' && args[1] === 'view') throw new Error('release not found');
      if (args[0] === 'release' && args[1] === 'list') {
        return 'v3.0.0-beta.155\nv3.0.0-beta.154\n' as never;
      }
      return '' as never;
    }) as unknown as typeof execFileSync);

    publishRelease('3.0.0-beta.155', { notesFile: '/tmp/notes.md' });

    expect(calls().some(c => c.cmd === 'git' && c.args[0] === 'tag')).toBe(false);
    // Pin the push-skip invariant directly (not just via shared-branch coupling).
    expect(calls().some(c => c.cmd === 'git' && c.args[0] === 'push')).toBe(false);
  });

  it('retry after the release exists (failed on demote) skips create and still demotes', () => {
    // A run that got past create but failed on the demote step must be
    // re-runnable — `gh release create` cannot be re-issued for an existing tag.
    mockedExec.mockImplementation(((_cmd: string, args: readonly string[]) => {
      if (args[0] === 'ls-remote') return '' as never; // tag on remote
      if (args[0] === 'release' && args[1] === 'view') return '' as never; // release EXISTS
      if (args[0] === 'release' && args[1] === 'list') {
        return 'v3.0.0-beta.155\nv3.0.0-beta.154\n' as never;
      }
      return '' as never;
    }) as unknown as typeof execFileSync);

    publishRelease('3.0.0-beta.155', { notesFile: '/tmp/notes.md' });

    // create is skipped (would hard-fail "already exists")...
    expect(calls().some(c => c.cmd === 'gh' && c.args[1] === 'create')).toBe(false);
    // ...but the demote still runs (it's the step that failed last time).
    const ghEdit = calls().find(c => c.cmd === 'gh' && c.args[1] === 'edit');
    expect(ghEdit?.args).toEqual(['release', 'edit', 'v3.0.0-beta.154', '--prerelease']);
  });

  it('retry after a failed push (local tag exists, remote missing) re-pushes WITHOUT re-tagging', () => {
    // The exact orphan-tag scenario the remote-gating fix exists for.
    mockedExec.mockImplementation(((_cmd: string, args: readonly string[]) => {
      if (args[0] === 'ls-remote') throw new Error('not on remote'); // remote missing
      if (args[0] === 'rev-parse') return '' as never; // local tag DOES exist (orphan)
      if (args[0] === 'release' && args[1] === 'view') throw new Error('release not found');
      if (args[0] === 'release' && args[1] === 'list') {
        return 'v3.0.0-beta.155\nv3.0.0-beta.154\n' as never;
      }
      return '' as never;
    }) as unknown as typeof execFileSync);

    publishRelease('3.0.0-beta.156', { notesFile: '/tmp/notes.md' });

    // Must NOT re-run `git tag -a` (would error "already exists")...
    expect(calls().some(c => c.cmd === 'git' && c.args[0] === 'tag' && c.args.includes('-a'))).toBe(
      false
    );
    // ...but MUST push the orphaned local tag.
    expect(calls().some(c => c.cmd === 'git' && c.args[0] === 'push')).toBe(true);
  });

  it('throws a helpful error when the notes file is missing', () => {
    mockedExists.mockReturnValue(false);
    expect(() => publishRelease('3.0.0-beta.155', { notesFile: '/tmp/nope.md' })).toThrow(
      /Release notes file not found/
    );
  });

  it('refuses a Breaking Changes notes file before any execFileSync call when broadcastAll is unset', () => {
    mockedRead.mockReturnValue(
      '### Breaking Changes\n\n- **prisma:** rename x (#1)\n\n### Features\n- y' as never
    );

    expect(() => publishRelease('3.0.0-beta.249', { notesFile: '/tmp/notes.md' })).toThrow(
      /--broadcast-all/
    );
    expect(mockedExec).not.toHaveBeenCalled();
  });

  it('refuses a Breaking Changes notes file in dryRun mode when broadcastAll is unset before any execFileSync call', () => {
    mockedRead.mockReturnValue(
      '### Breaking Changes\n\n- **prisma:** rename x (#1)\n\n### Features\n- y' as never
    );

    expect(() =>
      publishRelease('3.0.0-beta.249', { notesFile: '/tmp/notes.md', dryRun: true })
    ).toThrow(/--broadcast-all/);
    expect(mockedExec).not.toHaveBeenCalled();
  });

  it('proceeds and logs a warning when broadcastAll is true on a Breaking Changes notes file', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      mockedRead.mockReturnValue(
        '### Breaking Changes\n\n- **prisma:** rename x (#1)\n\n### Features\n- y' as never
      );
      stubTagAbsentThenReleaseList('v3.0.0-beta.155\nv3.0.0-beta.154\n');

      publishRelease('3.0.0-beta.155', { notesFile: '/tmp/notes.md', broadcastAll: true });

      const ghCreate = calls().find(c => c.cmd === 'gh' && c.args[1] === 'create');
      expect(ghCreate).toBeDefined();
      expect(logSpy.mock.calls.some(c => String(c[0]).includes('--broadcast-all'))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('refuses notes containing BREAKING_CHANGES_DRAFT_COMMENT alongside a real breaking entry even with broadcastAll: true, before any execFileSync call', () => {
    mockedRead.mockReturnValue(
      `### Breaking Changes\n\n${BREAKING_CHANGES_DRAFT_COMMENT}\n\n- **api:** remove old route (#1)\n` as never
    );

    expect(() =>
      publishRelease('3.0.0-beta.249', { notesFile: '/tmp/notes.md', broadcastAll: true })
    ).toThrow(/draft "Breaking Changes" HTML warning comment/);
    expect(mockedExec).not.toHaveBeenCalled();
  });

  it('dry-run performs no tag/release/flip side effects', () => {
    mockedExec.mockImplementation(((_cmd: string, args: readonly string[]) => {
      if (args[0] === 'ls-remote') throw new Error('not on remote');
      if (args[0] === 'rev-parse') throw new Error('absent');
      if (args[0] === 'release' && args[1] === 'view') throw new Error('release not found');
      if (args[0] === 'release' && args[1] === 'list') {
        return 'v3.0.0-beta.155\nv3.0.0-beta.154\n' as never;
      }
      return '' as never;
    }) as unknown as typeof execFileSync);

    publishRelease('3.0.0-beta.155', { notesFile: '/tmp/notes.md', dryRun: true });

    // Read-only probes still run (rev-parse existence, `gh release list` to
    // resolve the demote target), but NO mutating command executes.
    expect(calls().some(c => c.cmd === 'gh' && c.args[1] === 'create')).toBe(false);
    expect(calls().some(c => c.cmd === 'gh' && c.args[1] === 'edit')).toBe(false);
    expect(calls().some(c => c.cmd === 'git' && c.args[0] === 'push')).toBe(false);
    expect(calls().some(c => c.cmd === 'git' && c.args[0] === 'tag')).toBe(false);
  });
});
