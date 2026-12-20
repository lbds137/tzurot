import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rebuildReplaySample, type SpawnRebuildScriptFn } from './rebuild.js';
import { runReplay } from './runner.js';
import type { SampleFile, SavedTurn, VariantsFile } from './types.js';
import { applyVariantToTurn } from './variants.js';

const OWNER = '278863839632818186';

function makeRebuiltSample(overrides?: Partial<SavedTurn>): SampleFile {
  const systemText = 'PLATFORM_RULES\n\n<system_identity>You are Lyra.</system_identity>';
  const turn: SavedTurn = {
    id: 'turn-1',
    requestId: 'req-1',
    createdAt: '2026-07-15T12:00:00.000Z',
    personalityId: 'pers-1',
    channelId: 'chan-1',
    guildId: 'guild-1',
    model: 'glm-5.3',
    provider: 'zai-coding',
    durationMs: 0,
    data: {
      assembledPrompt: {
        messages: [
          { role: 'system', content: systemText },
          { role: 'user', content: '<from name="Vee">Hello Lyra</from>' },
        ],
        systemPromptSections: [
          { id: 'platform_constraints', tier: 'S0', offset: 0, chars: 14 },
          { id: 'system_identity', tier: 'S1', offset: 16, chars: 48 },
        ],
        totalTokenEstimate: 42,
      },
      llmConfig: {
        model: 'glm-5.3',
        provider: 'zai-coding',
        temperature: 0.7,
        maxTokens: 1024,
      },
      meta: {
        requestId: 'req-1',
        personalityId: 'pers-1',
        personalityName: 'Lyra',
      },
      rebuildMeta: {
        source: 'sample',
        ref: 'working-tree',
        realMessagesEnabled: false,
        embeddingsUsed: true,
        enrichments: {
          characterBlurbs: { status: 'included', count: 1 },
          recentDaysDigest: { status: 'included', count: 1 },
        },
      },
    },
    ...overrides,
  };
  return {
    savedAt: '2026-07-15T12:05:00.000Z',
    env: 'dev',
    days: 7,
    turns: [turn],
  };
}

describe('rebuildReplaySample', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-rebuild-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('refuses --env prod and unknown envs before resolving DB URL or spawning', async () => {
    const resolveDbUrl = vi.fn();
    const spawnScript = vi.fn<SpawnRebuildScriptFn>();

    await expect(
      rebuildReplaySample({
        env: 'prod',
        ownerDiscordId: OWNER,
        outRoot: workDir,
        resolveDbUrl,
        spawnScript,
      })
    ).rejects.toThrow(/refuses --env prod/);

    await expect(
      rebuildReplaySample({
        env: 'staging',
        ownerDiscordId: OWNER,
        outRoot: workDir,
        resolveDbUrl,
        spawnScript,
      })
    ).rejects.toThrow(/refuses --env staging/);

    expect(resolveDbUrl).not.toHaveBeenCalled();
    expect(spawnScript).not.toHaveBeenCalled();
  });

  it('enforces the gitignored reports/ boundary on --out and --parity-out', async () => {
    const resolveDbUrl = vi.fn(() => 'postgres://localhost/test');
    const spawnScript = vi.fn<SpawnRebuildScriptFn>();

    await expect(
      rebuildReplaySample({
        env: 'dev',
        ownerDiscordId: OWNER,
        outPath: 'outside.json',
        outRoot: workDir,
        resolveDbUrl,
        spawnScript,
      })
    ).rejects.toThrow(/--out must resolve under reports\//);

    await expect(
      rebuildReplaySample({
        env: 'dev',
        ownerDiscordId: OWNER,
        fromSamplePath: 'reports/prompt-replay/exact.json',
        outPath: 'reports/prompt-replay/rebuilt.json',
        parityOutPath: '../escape.json',
        outRoot: workDir,
        resolveDbUrl,
        spawnScript,
      })
    ).rejects.toThrow(/--parity-out must resolve under reports\//);

    expect(spawnScript).not.toHaveBeenCalled();
  });

  it('rejects --parity-out without --from-sample before resolving DB URL or spawning', async () => {
    const resolveDbUrl = vi.fn();
    const spawnScript = vi.fn<SpawnRebuildScriptFn>();

    await expect(
      rebuildReplaySample({
        env: 'dev',
        ownerDiscordId: OWNER,
        outPath: 'reports/prompt-replay/rebuilt.json',
        parityOutPath: 'reports/prompt-replay/parity.json',
        outRoot: workDir,
        resolveDbUrl,
        spawnScript,
      })
    ).rejects.toThrow('--parity-out requires --from-sample <file> to compare against.');

    expect(resolveDbUrl).not.toHaveBeenCalled();
    expect(spawnScript).not.toHaveBeenCalled();
  });

  it('forwards flags + DATABASE_URL to the ai-worker bridge script, enforces 0700/0600, and runs parity on --from-sample', async () => {
    const exactPath = join(workDir, 'reports', 'prompt-replay', 'exact.json');
    mkdirSync(join(workDir, 'reports', 'prompt-replay'), { recursive: true });
    writeFileSync(exactPath, JSON.stringify(makeRebuiltSample()));

    const outRel = 'reports/prompt-replay/rebuilt.json';
    const parityRel = 'reports/prompt-replay/parity.json';
    const logged: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });

    const spawnScript = vi.fn<SpawnRebuildScriptFn>(async (_scriptPath, scriptArgs, env) => {
      const outIdx = scriptArgs.indexOf('--out');
      const targetOut = scriptArgs[outIdx + 1];
      writeFileSync(targetOut, JSON.stringify(makeRebuiltSample()), { mode: 0o644 });
      expect(env.DATABASE_URL).toBe('postgres://dev-proxy/tzurot');
      return { exitCode: 0 };
    });

    const result = await rebuildReplaySample({
      env: 'dev',
      ownerDiscordId: OWNER,
      fromSamplePath: 'reports/prompt-replay/exact.json',
      days: 14,
      personalities: ['lyra', 'orion'],
      limit: 5,
      realMessages: 'false',
      omitEnrichments: true,
      skipEmbeddings: true,
      outPath: outRel,
      parityOutPath: parityRel,
      outRoot: workDir,
      repoRoot: workDir,
      resolveDbUrl: () => 'postgres://dev-proxy/tzurot',
      spawnScript,
    });

    expect(spawnScript).toHaveBeenCalledTimes(1);
    const [calledScript, calledArgs] = spawnScript.mock.calls[0];
    expect(calledScript).toBe(
      join(workDir, 'services', 'ai-worker', 'src', 'scripts', 'rebuildPromptSample.ts')
    );
    expect(calledArgs).toEqual([
      '--owner',
      OWNER,
      '--out',
      join(workDir, outRel),
      '--env',
      'dev',
      '--from-sample',
      exactPath,
      '--days',
      '14',
      '--personalities',
      'lyra,orion',
      '--limit',
      '5',
      '--real-messages',
      'false',
      '--omit-enrichments',
      '--skip-embeddings',
    ]);

    expect(statSync(join(workDir, outRel)).mode & 0o777).toBe(0o600);
    expect(statSync(join(workDir, 'reports', 'prompt-replay')).mode & 0o777).toBe(0o700);
    expect(statSync(join(workDir, parityRel)).mode & 0o777).toBe(0o600);
    expect(result.parityReport?.exactMatchCount).toBe(1);
    expect(logged.join('\n')).toContain('Exact-vs-Rebuilt Prompt Parity');
    expect(logged.join('\n')).toContain('persona_personality_digests');
  });

  it('creates a detached temp worktree with node_modules symlinks for --ref and removes it in finally on both success and failure', async () => {
    const repoDir = join(workDir, 'repo');
    mkdirSync(join(repoDir, 'services', 'ai-worker', 'src'), { recursive: true });
    mkdirSync(join(repoDir, 'node_modules', 'dummy-pkg'), { recursive: true });
    mkdirSync(join(repoDir, 'services', 'ai-worker', 'node_modules', 'ai-pkg'), {
      recursive: true,
    });
    writeFileSync(
      join(repoDir, 'services', 'ai-worker', 'src', 'stub.ts'),
      'export const x = 1;\n'
    );
    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\nservices/ai-worker/node_modules/\n');

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
    const firstSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf-8',
    }).trim();
    writeFileSync(
      join(repoDir, 'services', 'ai-worker', 'src', 'stub.ts'),
      'export const x = 2;\n'
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'second'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf-8',
    }).trim();

    let observedAiWorkerRoot = '';
    const okSpawn = vi.fn<SpawnRebuildScriptFn>(async (_script, args) => {
      const rootIdx = args.indexOf('--ai-worker-root');
      const refIdx = args.indexOf('--source-ref');
      const wsPkgIdx = args.indexOf('--workspace-packages-commit');
      observedAiWorkerRoot = args[rootIdx + 1];
      expect(args[refIdx + 1]).toBe(firstSha);
      expect(wsPkgIdx).toBeGreaterThan(-1);
      expect(args[wsPkgIdx + 1]).toBe(headSha);
      const wtDir = join(observedAiWorkerRoot, '..', '..');
      expect(lstatSync(join(wtDir, 'node_modules')).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(wtDir, 'services', 'ai-worker', 'node_modules')).isSymbolicLink()).toBe(
        true
      );
      const outIdx = args.indexOf('--out');
      writeFileSync(args[outIdx + 1], JSON.stringify(makeRebuiltSample()));
      return { exitCode: 0 };
    });

    const okResult = await rebuildReplaySample({
      env: 'local',
      ownerDiscordId: OWNER,
      ref: 'HEAD~1',
      outPath: 'reports/prompt-replay/ref-ok.json',
      outRoot: workDir,
      repoRoot: repoDir,
      resolveDbUrl: () => 'postgres://localhost/test',
      spawnScript: okSpawn,
    });
    expect(okResult.sourceRef).toBe(firstSha);
    expect(existsSync(observedAiWorkerRoot)).toBe(false);

    // Confirm worktree is ALSO removed when the child script fails.
    let failedAiWorkerRoot = '';
    const failSpawn = vi.fn<SpawnRebuildScriptFn>(async (_script, args) => {
      failedAiWorkerRoot = args[args.indexOf('--ai-worker-root') + 1];
      expect(existsSync(failedAiWorkerRoot)).toBe(true);
      return { exitCode: 1 };
    });

    await expect(
      rebuildReplaySample({
        env: 'local',
        ownerDiscordId: OWNER,
        ref: 'HEAD',
        outPath: 'reports/prompt-replay/ref-fail.json',
        outRoot: workDir,
        repoRoot: repoDir,
        resolveDbUrl: () => 'postgres://localhost/test',
        spawnScript: failSpawn,
      })
    ).rejects.toThrow(/exited with code 1/);
    expect(existsSync(failedAiWorkerRoot)).toBe(false);

    // Rejects an unresolvable or flag-shaped ref safely via --end-of-options.
    await expect(
      rebuildReplaySample({
        env: 'local',
        ownerDiscordId: OWNER,
        ref: '--help',
        outPath: 'reports/prompt-replay/ref-bad.json',
        outRoot: workDir,
        repoRoot: repoDir,
        resolveDbUrl: () => 'postgres://localhost/test',
        spawnScript: okSpawn,
      })
    ).rejects.toThrow(/could not be resolved to a commit/);
  });

  it('real-chain compatibility: a rebuilt SampleFile works directly with slice-1 applyVariantToTurn and runReplay({ dryRun: true })', async () => {
    const sample = makeRebuiltSample();
    const variant: VariantsFile['variants'][number] = {
      name: 'calm-rewrite',
      edits: [
        {
          kind: 'replace-in-section',
          section: 'system_identity',
          find: 'Lyra',
          replacement: 'Lyra Prime',
        },
        {
          kind: 'append-after-history',
          text: 'Keep replies concise.',
        },
      ],
    };

    const edited = applyVariantToTurn(sample.turns[0], variant);
    expect(edited[0].content).toContain('You are Lyra Prime.');
    expect(edited[1].content).toContain('Keep replies concise.');

    const samplePath = join(workDir, 'reports', 'prompt-replay', 'rebuilt-chain.json');
    const variantsPath = join(workDir, 'variants.json');
    mkdirSync(join(workDir, 'reports', 'prompt-replay'), { recursive: true });
    writeFileSync(samplePath, JSON.stringify(sample));
    writeFileSync(variantsPath, JSON.stringify({ variants: [variant] } satisfies VariantsFile));

    const dryRunLogs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      dryRunLogs.push(args.map(String).join(' '));
    });

    await runReplay({
      samplePath,
      variantsPath,
      dryRun: true,
      outRoot: workDir,
    });

    const out = dryRunLogs.join('\n');
    expect(out).toContain('DRY RUN — zero model calls. turns=1 arms=3 repeats=1');
    expect(out).toContain('arm variant:calm-rewrite: 1 calls');
  });
});
