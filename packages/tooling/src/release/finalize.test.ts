import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => false),
  mkdtempSync: vi.fn(() => '/tmp/tzurot-finalize-abc123'),
  readFileSync: vi.fn(() => ''),
  rmSync: vi.fn(),
}));

const mockedExec = vi.mocked(execFileSync);
const mockedExists = vi.mocked(existsSync);
const mockedMkdtemp = vi.mocked(mkdtempSync);
const mockedRead = vi.mocked(readFileSync);
const mockedRm = vi.mocked(rmSync);

// Import AFTER the mocks so the module bindings capture the vi.mock versions.
import { finalizeRelease, findDevelopRebaseWorktree, findDevelopWorktree } from './finalize.js';

const DEFAULT_DEVELOP_WT = '/repo/wt-develop';
const DEFAULT_WORKTREE_LIST = `worktree ${DEFAULT_DEVELOP_WT}\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/develop\n`;
const NO_DEVELOP_WORKTREE_LIST = `worktree /repo/main\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/main\n`;
const TMP_WT = '/tmp/tzurot-finalize-abc123';

function stripDashC(args: readonly string[]): readonly string[] {
  if (args[0] === '-C' && args.length >= 2) {
    return args.slice(2);
  }
  return args;
}

/**
 * Lookup table helper: strips an optional leading `-C <path>` when matching
 * subcommand keys. Defaults to a worktree holding `refs/heads/develop`, a clean
 * working tree, zero-commit rev-list, and an empty release list.
 */
function mockGit(
  overrides: Record<string, string | ((args: readonly string[]) => string)> = {}
): void {
  mockedExec.mockImplementation(((cmd: string, args: readonly string[]) => {
    // The first arg after 'git'/'gh' identifies the subcommand (e.g.
    // 'status', 'rev-list', 'release'); the second arg disambiguates for
    // subcommands that share a name across cases. gh keys are prefixed
    // ('gh release list') so they can't collide with git subcommands.
    const normalized = stripDashC(args);
    const key = (cmd === 'gh' ? 'gh ' : '') + normalized.slice(0, 2).join(' ');
    const subKey = normalized[0];
    if (key in overrides) {
      const v = overrides[key];
      return typeof v === 'function' ? v(args) : v;
    }
    if (cmd !== 'gh' && subKey in overrides) {
      const v = overrides[subKey];
      return typeof v === 'function' ? v(args) : v;
    }
    // Defaults: worktree holding refs/heads/develop, clean tree, zero-commit rev-list, empty release list.
    if (key === 'worktree list') return DEFAULT_WORKTREE_LIST;
    if (subKey === 'status') return '';
    if (key === 'rev-list --count') return '0\n';
    if (key === 'gh release list') return '[]';
    if (key === 'rev-parse origin/develop') return 'old-origin-dev-sha\n';
    if (key === 'rev-parse HEAD') return 'new-rebased-sha\n';
    if (key === 'rev-parse --git-dir') return '.git\n';
    if (key === 'rev-parse --verify') {
      throw new Error('fatal: Needed a single revision');
    }
    // isAlreadyRebasedOntoMain defaults to "not resumable" (not an ancestor
    // of main), so every test that doesn't care about the resumed-finalize
    // path keeps taking the ordinary `pull --ff-only origin develop` branch
    // it took before that check existed.
    if (key === 'merge-base --is-ancestor') {
      throw new Error("fatal: Not a valid commit name 'origin/main'");
    }
    if (subKey === 'cherry') return 'abc1234 placeholder commit\n';
    return '';
  }) as unknown as typeof execFileSync);
}

function gitInvocations(): string[] {
  return mockedExec.mock.calls.filter(c => c[0] === 'git').map(c => (c[1] as string[]).join(' '));
}

describe('findDevelopWorktree', () => {
  it('returns the main checkout path when it holds refs/heads/develop', () => {
    const out = [
      'worktree /repo/tzurot',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/develop',
      '',
    ].join('\n');
    expect(findDevelopWorktree(out)).toBe('/repo/tzurot');
  });

  it('returns a secondary worktree holding develop when the main checkout is on main or detached', () => {
    const out = [
      'worktree /repo/tzurot',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      '',
      'worktree /repo/develop-board',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/develop',
    ].join('\n');
    expect(findDevelopWorktree(out)).toBe('/repo/develop-board');
  });

  it('preserves spaces in worktree paths', () => {
    const out = [
      'worktree /repo/my worktree dir',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/develop',
    ].join('\n');
    expect(findDevelopWorktree(out)).toBe('/repo/my worktree dir');
  });

  it('includes locked worktrees holding develop', () => {
    const out = [
      'worktree /repo/locked-dev',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/develop',
      'locked reason here',
    ].join('\n');
    expect(findDevelopWorktree(out)).toBe('/repo/locked-dev');
  });

  it('skips prunable worktrees holding develop', () => {
    const out = [
      'worktree /repo/stale-dev',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/develop',
      'prunable gitdir file points to non-existent location',
      '',
      'worktree /repo/live-dev',
      'HEAD 3333333333333333333333333333333333333333',
      'branch refs/heads/develop',
    ].join('\n');
    expect(findDevelopWorktree(out)).toBe('/repo/live-dev');
  });

  it('returns null when no non-prunable worktree holds refs/heads/develop', () => {
    const out = [
      'worktree /repo/tzurot',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/main',
      '',
      'worktree /repo/prunable-dev',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/develop',
      'prunable',
    ].join('\n');
    expect(findDevelopWorktree(out)).toBeNull();
  });

  it('handles bare and detached entries before a trailing develop block with no blank line', () => {
    const out = [
      'worktree /repo/bare.git',
      'bare',
      'worktree /repo/detached-wt',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      'worktree /repo/trailing-dev',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/develop',
    ].join('\n');
    expect(findDevelopWorktree(out)).toBe('/repo/trailing-dev');
  });
});

describe('findDevelopRebaseWorktree', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExists.mockReturnValue(false);
    mockedRead.mockReturnValue('' as never);
    mockGit();
  });

  it.each(['rebase-merge', 'rebase-apply'])(
    'detects a detached worktree rebasing develop via %s/head-name',
    subdir => {
      const out = [
        'worktree /repo/rebasing-dev',
        'HEAD 2222222222222222222222222222222222222222',
        'detached',
      ].join('\n');
      mockedExists.mockImplementation(p => String(p).endsWith(`${subdir}/head-name`));
      mockedRead.mockReturnValue('refs/heads/develop\n' as never);

      expect(findDevelopRebaseWorktree(out)).toBe('/repo/rebasing-dev');
    }
  );

  it('returns null when a detached worktree is rebasing a different branch', () => {
    const out = [
      'worktree /repo/rebasing-other',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
    ].join('\n');
    mockedExists.mockImplementation(p => String(p).endsWith('rebase-merge/head-name'));
    mockedRead.mockReturnValue('refs/heads/feat/other\n' as never);

    expect(findDevelopRebaseWorktree(out)).toBeNull();
  });

  it('skips a prunable detached worktree even when head-name is refs/heads/develop', () => {
    const out = [
      'worktree /repo/stale-rebasing-dev',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      'prunable gitdir file points to non-existent location',
    ].join('\n');
    mockedExists.mockImplementation(p => String(p).endsWith('rebase-merge/head-name'));
    mockedRead.mockReturnValue('refs/heads/develop\n' as never);

    expect(findDevelopRebaseWorktree(out)).toBeNull();
  });

  it('returns null (fail-open) when rev-parse --git-dir throws', () => {
    const out = [
      'worktree /repo/broken-wt',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
    ].join('\n');
    mockGit({
      'rev-parse --git-dir': () => {
        throw new Error('fatal: not a git repository');
      },
    });

    expect(findDevelopRebaseWorktree(out)).toBeNull();
  });

  it('returns null (fail-open) when reading head-name throws', () => {
    const out = [
      'worktree /repo/unreadable-wt',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
    ].join('\n');
    mockedExists.mockImplementation(p => String(p).endsWith('rebase-merge/head-name'));
    mockedRead.mockImplementation(() => {
      throw new Error('EACCES: permission denied');
    });

    expect(findDevelopRebaseWorktree(out)).toBeNull();
  });
});

describe('finalizeRelease', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExists.mockReturnValue(false);
    mockedMkdtemp.mockReturnValue(TMP_WT);
    mockedRead.mockReturnValue('' as never);
    // Silence console output unless a test explicitly checks it.
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  describe('no-op path', () => {
    it('exits early when develop already contains every main commit', async () => {
      mockGit({ 'rev-list --count': '0\n' });

      await finalizeRelease({ yes: true });

      const invocations = gitInvocations();
      // Should fetch and check ahead-count, but NOT checkout, pull, rebase, push.
      expect(invocations).toContain('fetch --all');
      expect(invocations).toContain('rev-list --count origin/develop..origin/main');
      expect(invocations.some(cmd => cmd.includes('checkout'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('rebase'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('push'))).toBe(false);
    });
  });

  describe('existing develop worktree happy path', () => {
    it('pulls and rebases in the develop worktree without checking out main or develop, and pushes from the invoking checkout', async () => {
      mockGit({ 'rev-list --count': '3\n' });

      await finalizeRelease({ yes: true });

      const invocations = gitInvocations();
      expect(invocations.some(cmd => cmd.includes('checkout'))).toBe(false);

      const statusIdx = invocations.indexOf(
        `-C ${DEFAULT_DEVELOP_WT} status --porcelain --untracked-files=no`
      );
      const fetchIdx = invocations.indexOf('fetch --all');
      const pullDevIdx = invocations.indexOf(
        `-C ${DEFAULT_DEVELOP_WT} pull --ff-only origin develop`
      );
      const rebaseIdx = invocations.indexOf(`-C ${DEFAULT_DEVELOP_WT} rebase origin/main`);
      const pushIdx = invocations.indexOf('push --force-with-lease origin develop');

      expect(statusIdx).toBeGreaterThanOrEqual(0);
      expect(fetchIdx).toBeGreaterThan(statusIdx);
      expect(pullDevIdx).toBeGreaterThan(fetchIdx);
      expect(rebaseIdx).toBeGreaterThan(pullDevIdx);
      expect(pushIdx).toBeGreaterThan(rebaseIdx);
      expect(mockedMkdtemp).not.toHaveBeenCalled();
    });

    it('succeeds when the invoking checkout is dirty and the develop worktree is clean', async () => {
      mockGit({
        'rev-list --count': '3\n',
        status: args => (args[0] === '-C' && args[1] === DEFAULT_DEVELOP_WT ? '' : 'M dirty.ts\n'),
      });

      await expect(finalizeRelease({ yes: true })).resolves.toBeUndefined();
      expect(gitInvocations()).toContain('push --force-with-lease origin develop');
    });

    it('logs a recovery hint when push fails after rebasing in the develop worktree', async () => {
      mockGit({
        'rev-list --count': '3\n',
        push: () => {
          throw new Error('Pushed ref tree differs');
        },
      });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(/Pushed ref tree differs/);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(`re-run release:finalize from '${DEFAULT_DEVELOP_WT}'`)
      );
    });
  });

  describe('resumed finalize (ff-only pull skip)', () => {
    it('skips the develop pull when the develop worktree already holds main and every origin/develop commit', async () => {
      mockGit({
        'rev-list --count': '3\n',
        'merge-base --is-ancestor': '',
        cherry: '',
      });

      await finalizeRelease({ yes: true });

      const invocations = gitInvocations();
      expect(invocations).not.toContain(`-C ${DEFAULT_DEVELOP_WT} pull --ff-only origin develop`);
      expect(invocations).toContain(
        `-C ${DEFAULT_DEVELOP_WT} merge-base --is-ancestor origin/main HEAD`
      );
      expect(invocations).toContain(`-C ${DEFAULT_DEVELOP_WT} cherry HEAD origin/develop`);
      expect(invocations).toContain('push --force-with-lease origin develop');
    });

    it('still runs the develop pull, and its failure still propagates, when origin/develop holds commits HEAD lacks', async () => {
      // merge-base succeeds (HEAD already CONTAINS origin/main) but cherry is
      // non-empty (origin/develop has commits HEAD doesn't) — the predicate
      // must require BOTH, so this alone must NOT skip the pull.
      let pullCallCount = 0;
      mockGit({
        'rev-list --count': '3\n',
        'merge-base --is-ancestor': '',
        cherry: 'abc1234 a commit HEAD does not have\n',
        pull: () => {
          pullCallCount += 1;
          throw new Error('fatal: Not possible to fast-forward, aborting.');
        },
      });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(/Not possible to fast-forward/);
      expect(pullCallCount).toBe(1);
    });

    it('still runs the develop pull when `merge-base --is-ancestor` itself fails', async () => {
      mockGit({
        'rev-list --count': '3\n',
        'merge-base --is-ancestor': () => {
          throw new Error("fatal: Not a valid commit name 'origin/main'");
        },
        cherry: '',
      });

      await finalizeRelease({ yes: true });

      const invocations = gitInvocations();
      expect(invocations).toContain(`-C ${DEFAULT_DEVELOP_WT} pull --ff-only origin develop`);
      expect(invocations).toContain('push --force-with-lease origin develop');
    });
  });

  describe('temporary detached worktree (no worktree holds develop)', () => {
    it('rebases in a temp worktree, pushes with explicit lease, updates matching local develop ref, and cleans up', async () => {
      mockGit({
        'worktree list': NO_DEVELOP_WORKTREE_LIST,
        'rev-list --count': '3\n',
        'rev-parse --verify': 'old-origin-dev-sha\n',
      });

      await finalizeRelease({ yes: true });

      const invocations = gitInvocations();
      expect(invocations.some(cmd => cmd.includes('status'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('checkout'))).toBe(false);

      const addIdx = invocations.indexOf(`worktree add --detach ${TMP_WT} origin/develop`);
      const rebaseIdx = invocations.indexOf(`-C ${TMP_WT} rebase origin/main`);
      const revParseIdx = invocations.indexOf(`-C ${TMP_WT} rev-parse HEAD`);
      const pushIdx = invocations.indexOf(
        'push --force-with-lease=refs/heads/develop:old-origin-dev-sha origin new-rebased-sha:refs/heads/develop'
      );
      const updateRefIdx = invocations.indexOf(
        'update-ref refs/heads/develop new-rebased-sha old-origin-dev-sha'
      );
      const removeIdx = invocations.indexOf(`worktree remove --force ${TMP_WT}`);

      expect(addIdx).toBeGreaterThanOrEqual(0);
      expect(rebaseIdx).toBeGreaterThan(addIdx);
      expect(revParseIdx).toBeGreaterThan(rebaseIdx);
      expect(pushIdx).toBeGreaterThan(revParseIdx);
      expect(updateRefIdx).toBeGreaterThan(pushIdx);
      expect(removeIdx).toBeGreaterThan(updateRefIdx);
      expect(mockedRm).toHaveBeenCalledWith(TMP_WT, { recursive: true, force: true });
    });

    it('skips update-ref when local develop is absent or diverged from origin/develop', async () => {
      mockGit({
        'worktree list': NO_DEVELOP_WORKTREE_LIST,
        'rev-list --count': '3\n',
        'rev-parse --verify': 'different-local-sha\n',
      });

      await finalizeRelease({ yes: true });

      expect(gitInvocations().some(cmd => cmd.startsWith('update-ref'))).toBe(false);
      expect(gitInvocations()).toContain(`worktree remove --force ${TMP_WT}`);
    });

    it('cleans up the temp worktree when rebase conflicts and re-throws the original error', async () => {
      let rebaseAttempted = false;
      mockGit({
        'worktree list': NO_DEVELOP_WORKTREE_LIST,
        'rev-list --count': '3\n',
        rebase: () => {
          if (!rebaseAttempted) {
            rebaseAttempted = true;
            throw new Error('CONFLICT: merge conflict in foo.ts');
          }
          return '';
        },
      });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(/CONFLICT/);
      const invocations = gitInvocations();
      expect(invocations).toContain(`-C ${TMP_WT} rebase --abort`);
      expect(invocations).toContain(`worktree remove --force ${TMP_WT}`);
      expect(mockedRm).toHaveBeenCalledWith(TMP_WT, { recursive: true, force: true });
    });

    it('cleans up the temp worktree and falls back to worktree prune when push and remove both fail', async () => {
      mockGit({
        'worktree list': NO_DEVELOP_WORKTREE_LIST,
        'rev-list --count': '3\n',
        push: () => {
          throw new Error('remote rejected');
        },
        'worktree remove': () => {
          throw new Error('remove failed');
        },
      });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(/remote rejected/);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Push failed after rebasing in a temporary worktree')
      );
      const invocations = gitInvocations();
      expect(invocations).toContain(`worktree remove --force ${TMP_WT}`);
      expect(invocations).toContain('worktree prune');
      expect(mockedRm).toHaveBeenCalledWith(TMP_WT, { recursive: true, force: true });
    });

    it('previews temp worktree steps in dry-run without creating a directory or worktree', async () => {
      mockGit({
        'worktree list': NO_DEVELOP_WORKTREE_LIST,
        'rev-list --count': '3\n',
      });

      await finalizeRelease({ dryRun: true, yes: true });

      const invocations = gitInvocations();
      expect(invocations).toContain('fetch --all');
      expect(invocations).toContain('rev-list --count origin/develop..origin/main');
      expect(invocations).toContain('rev-parse origin/develop');
      expect(invocations.some(cmd => cmd.startsWith('worktree add'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('rebase'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('push'))).toBe(false);
      expect(mockedMkdtemp).not.toHaveBeenCalled();
    });

    it('ignores a dirty invoking checkout when no worktree holds develop', async () => {
      mockGit({
        'worktree list': NO_DEVELOP_WORKTREE_LIST,
        status: 'M some-file.ts\n',
        'rev-list --count': '3\n',
      });

      await expect(finalizeRelease({ yes: true })).resolves.toBeUndefined();
      expect(gitInvocations().some(cmd => cmd.includes('status'))).toBe(false);
    });

    it.each(['rebase-merge', 'rebase-apply'])(
      'refuses before fetch when a detached worktree has %s/head-name equal to refs/heads/develop',
      async subdir => {
        mockGit({
          'worktree list': [
            'worktree /repo/rebasing-dev',
            'HEAD 2222222222222222222222222222222222222222',
            'detached',
          ].join('\n'),
        });
        mockedExists.mockImplementation(p => String(p).endsWith(`${subdir}/head-name`));
        mockedRead.mockReturnValue('refs/heads/develop\n' as never);

        await expect(finalizeRelease({ yes: true })).rejects.toThrow(
          /Worktree '\/repo\/rebasing-dev' has a rebase of develop in progress/
        );
        expect(gitInvocations()).not.toContain('fetch --all');
      }
    );

    it('warns without throwing in dry-run when a detached worktree is rebasing develop', async () => {
      mockGit({
        'worktree list': [
          'worktree /repo/rebasing-dev',
          'HEAD 2222222222222222222222222222222222222222',
          'detached',
        ].join('\n'),
      });
      mockedExists.mockImplementation(p => String(p).endsWith('rebase-merge/head-name'));
      mockedRead.mockReturnValue('refs/heads/develop\n' as never);

      await expect(finalizeRelease({ dryRun: true, yes: true })).resolves.toBeUndefined();
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining("Worktree '/repo/rebasing-dev' has a rebase of develop in progress")
      );
    });
  });

  describe('prerelease sweep', () => {
    const RELEASES = JSON.stringify([
      { tagName: 'v3.0.0-beta.159', isPrerelease: false, isLatest: true },
      { tagName: 'v3.0.0-beta.158', isPrerelease: false, isLatest: false },
      { tagName: 'v3.0.0-beta.157', isPrerelease: true, isLatest: false },
    ]);

    it('flips every non-latest, non-prerelease release (and only those)', async () => {
      mockGit({ 'gh release list': RELEASES });

      await finalizeRelease({ yes: true });

      const ghEdits = mockedExec.mock.calls
        .filter(c => c[0] === 'gh' && (c[1] as string[])[1] === 'edit')
        .map(c => (c[1] as string[]).join(' '));
      expect(ghEdits).toEqual(['release edit v3.0.0-beta.158 --prerelease']);
    });

    it('never flips a STABLE release, even when older and unmarked', async () => {
      // Owner rule: the flip is scoped to alpha/beta/rc streams only —
      // regular releases keep full-release status regardless of age.
      mockGit({
        'gh release list': JSON.stringify([
          { tagName: 'v3.1.0', isPrerelease: false, isLatest: true },
          { tagName: 'v3.0.0', isPrerelease: false, isLatest: false },
          { tagName: 'v3.0.0-rc.2', isPrerelease: false, isLatest: false },
          { tagName: 'v3.0.0-alpha.1', isPrerelease: false, isLatest: false },
        ]),
      });

      await finalizeRelease({ yes: true });

      const ghEdits = mockedExec.mock.calls
        .filter(c => c[0] === 'gh' && (c[1] as string[])[1] === 'edit')
        .map(c => (c[1] as string[])[2]);
      // rc + alpha flip; the stable v3.0.0 does NOT
      expect(ghEdits.sort()).toEqual(['v3.0.0-alpha.1', 'v3.0.0-rc.2']);
    });

    it('is a no-op when flags are already in order', async () => {
      mockGit({
        'gh release list': JSON.stringify([
          { tagName: 'v3.0.0-beta.159', isPrerelease: false, isLatest: true },
          { tagName: 'v3.0.0-beta.158', isPrerelease: true, isLatest: false },
        ]),
      });

      await finalizeRelease({ yes: true });

      expect(
        mockedExec.mock.calls.some(c => c[0] === 'gh' && (c[1] as string[])[1] === 'edit')
      ).toBe(false);
    });

    it('previews (never edits) in dry-run', async () => {
      mockGit({ 'gh release list': RELEASES, 'rev-list --count': '2\n' });

      await finalizeRelease({ dryRun: true });

      expect(
        mockedExec.mock.calls.some(c => c[0] === 'gh' && (c[1] as string[])[1] === 'edit')
      ).toBe(false);
    });

    it('fails SOFT when gh errors — the finalize sequence still completes', async () => {
      mockGit({
        'gh release list': () => {
          throw new Error('gh not authenticated');
        },
        'rev-list --count': '3\n',
      });

      await finalizeRelease({ yes: true });

      expect(gitInvocations()).toContain('push --force-with-lease origin develop');
    });

    it('fails SOFT on a non-array gh payload (gh error text on stdout with exit 0)', async () => {
      mockGit({
        'gh release list': '{"message": "API rate limit exceeded"}',
        'rev-list --count': '3\n',
      });

      await finalizeRelease({ yes: true });

      expect(gitInvocations()).toContain('push --force-with-lease origin develop');
      expect(
        mockedExec.mock.calls.some(c => c[0] === 'gh' && (c[1] as string[])[1] === 'edit')
      ).toBe(false);
    });

    it('runs even on the git no-op path (heals flags on re-runs)', async () => {
      mockGit({ 'gh release list': RELEASES, 'rev-list --count': '0\n' });

      await finalizeRelease({ yes: true });

      const ghEdits = mockedExec.mock.calls.filter(
        c => c[0] === 'gh' && (c[1] as string[])[1] === 'edit'
      );
      expect(ghEdits).toHaveLength(1);
    });
  });

  describe('dirty working tree', () => {
    it('refuses to run if the develop worktree shows uncommitted tracked changes', async () => {
      mockGit({ status: 'M some-file.ts\n' });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(
        new RegExp(
          `Worktree '${DEFAULT_DEVELOP_WT}' \\(holding develop\\) has uncommitted tracked changes`
        )
      );

      expect(gitInvocations()).not.toContain('fetch --all');
    });

    it('uses -C <wt> and --untracked-files=no so stray untracked files do not block', async () => {
      // The default mock returns '' from `status`, so this test locks in the
      // flag shape rather than the behavior. `git status --porcelain
      // --untracked-files=no` excludes ??-prefixed lines, meaning a stray
      // notes.txt or .env.local is ignored — matches the actual risk surface.
      mockGit({ status: '' });

      await finalizeRelease({ yes: true });

      const statusCall = mockedExec.mock.calls.find(
        c => c[0] === 'git' && stripDashC(c[1] as string[])[0] === 'status'
      );
      expect(statusCall).toBeDefined();
      expect(statusCall![1]).toEqual([
        '-C',
        DEFAULT_DEVELOP_WT,
        'status',
        '--porcelain',
        '--untracked-files=no',
      ]);
    });

    it('skips the clean-tree check in dry-run mode even when rebase is needed', async () => {
      // Dry-run is preview-only — inspecting state while mid-work should be
      // allowed. Use count = 3 so dry-run actually traverses the full preview
      // path (not just the no-op exit); this proves the clean-tree check is
      // truly bypassed, not just sidestepped by the no-op early-return.
      mockGit({ status: 'M some-file.ts\n', 'rev-list --count': '3\n' });

      await expect(finalizeRelease({ dryRun: true, yes: true })).resolves.toBeUndefined();
    });
  });

  describe('rebase conflict handling', () => {
    it('aborts the rebase in the develop worktree and re-throws when rebase fails', async () => {
      let rebaseAttempted = false;
      let abortCalled = false;
      mockGit({
        'rev-list --count': '3\n',
        rebase: args => {
          if (!rebaseAttempted) {
            rebaseAttempted = true;
            throw new Error('CONFLICT: merge conflict in foo.ts');
          }
          expect(args).toEqual(['-C', DEFAULT_DEVELOP_WT, 'rebase', '--abort']);
          abortCalled = true;
          return '';
        },
      });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(/CONFLICT/);
      // Verify --abort was attempted — leaving the user in a rebase-in-progress
      // state would be worse than the original conflict.
      expect(rebaseAttempted).toBe(true);
      expect(abortCalled).toBe(true);
    });

    it('swallows a secondary --abort failure to surface the original error', async () => {
      // Scenario: the initial rebase throws a CONFLICT, and the subsequent
      // `rebase --abort` cleanup ALSO throws. The primary CONFLICT is what the
      // user needs to see — the secondary abort failure should not shadow it.
      let rebaseCallCount = 0;
      mockGit({
        'rev-list --count': '3\n',
        rebase: () => {
          rebaseCallCount += 1;
          // Distinguish the scenarios: first call is the real rebase, second
          // is the --abort cleanup. Both throw, with different messages so the
          // test proves we surface the ORIGINAL error, not the cleanup error.
          if (rebaseCallCount === 1) {
            throw new Error('CONFLICT: original error');
          }
          throw new Error('SECONDARY: abort failed');
        },
      });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(/CONFLICT: original error/);
      expect(rebaseCallCount).toBe(2);
    });
  });

  describe('dry-run mode', () => {
    it('runs the read-only fetch + ahead-count but never pull/rebase/push', async () => {
      // fetch + rev-list are read-only and MUST run even in dry-run so the
      // preview reflects fresh remote state. Writes must never fire.
      mockGit({ 'rev-list --count': '3\n' });

      await finalizeRelease({ dryRun: true, yes: true });

      const invocations = gitInvocations();
      expect(invocations).toContain('fetch --all');
      expect(invocations).toContain('rev-list --count origin/develop..origin/main');
      expect(invocations.some(cmd => cmd.includes('checkout'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('pull'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('rebase'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('push'))).toBe(false);
    });

    it('fetches BEFORE reading the ahead-count so the preview is not stale', async () => {
      // The bug this pins: dry-run skipped `git fetch --all`, so the
      // ahead-count `rev-list` read stale remote-tracking refs and could
      // falsely report "nothing to finalize" on a genuinely-diverged
      // develop/main. fetch is read-only, so it's safe in preview mode.
      mockGit({ 'rev-list --count': '3\n' });

      await finalizeRelease({ dryRun: true, yes: true });

      const invocations = gitInvocations();
      const fetchIdx = invocations.indexOf('fetch --all');
      const revListIdx = invocations.indexOf('rev-list --count origin/develop..origin/main');
      expect(fetchIdx).toBeGreaterThanOrEqual(0);
      expect(revListIdx).toBeGreaterThan(fetchIdx);
    });
  });

  describe('non-TTY safety', () => {
    it('throws when stdin is non-TTY and --yes is omitted', async () => {
      // A CI pipeline that forgets --yes must fail LOUDLY (non-zero exit)
      // rather than silently "abort" and exit 0 — otherwise a missing flag
      // looks indistinguishable from a successful run.
      const originalIsTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', {
        value: false,
        configurable: true,
      });

      try {
        mockGit({ 'rev-list --count': '3\n' });

        await expect(finalizeRelease({})).rejects.toThrow(/Non-TTY stdin requires --yes/);

        const invocations = gitInvocations();
        expect(invocations.some(cmd => cmd.includes('rebase'))).toBe(false);
        expect(invocations.some(cmd => cmd.includes('push'))).toBe(false);
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', {
          value: originalIsTTY,
          configurable: true,
        });
      }
    });
  });

  // Interactive-abort path (TTY + user types 'n') is not directly tested:
  // mocking readline reliably requires either module-level `vi.mock` or
  // `vi.resetModules` + dynamic import. The two endpoints of the confirmation
  // gate ARE pinned — `--yes` (happy path) and non-TTY no-yes (throw).

  describe('edge cases', () => {
    it('throws a descriptive error on malformed rev-list output', async () => {
      // If git's rev-list returns something un-parseable as an integer, a
      // helpful error beats a silent NaN propagating through the rest of the flow.
      mockGit({ 'rev-list --count': 'not-a-number\n' });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(/Unexpected rev-list output/);
    });

    it('propagates pull errors without attempting recovery (intentional)', async () => {
      // If `pull --ff-only origin develop` fails (e.g., local develop diverged
      // from origin/develop), the error surfaces as-is rather than adding
      // speculative rollback logic where git's own message is already clear.
      mockGit({
        'rev-list --count': '3\n',
        pull: () => {
          throw new Error('fatal: Not possible to fast-forward, aborting.');
        },
      });

      await expect(finalizeRelease({ yes: true })).rejects.toThrow(/Not possible to fast-forward/);

      const invocations = gitInvocations();
      expect(invocations).toContain(`-C ${DEFAULT_DEVELOP_WT} pull --ff-only origin develop`);
      expect(invocations.some(cmd => cmd.includes('rebase'))).toBe(false);
      expect(invocations.some(cmd => cmd.includes('push'))).toBe(false);
    });
  });
});
