import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cac } from 'cac';

import { registerPromptCommands } from './prompt.js';

vi.mock('../utils/env-runner.js', () => ({
  validateEnvironment: vi.fn(),
}));

vi.mock('../prompt/voice-probes.js', () => ({
  parseDepthsOption: vi.fn().mockReturnValue([5, 10]),
}));

vi.mock('../prompt/mine-voice-probes.js', () => ({
  mineVoiceProbes: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../prompt/prompt-replay/save.js', () => ({
  saveReplaySample: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../prompt/prompt-replay/rebuild.js', async () => {
  const actual = await vi.importActual<typeof import('../prompt/prompt-replay/rebuild.js')>(
    '../prompt/prompt-replay/rebuild.js'
  );
  return {
    assertLocalOrDevRebuildEnv: actual.assertLocalOrDevRebuildEnv,
    rebuildReplaySample: vi.fn().mockResolvedValue({
      outPath: 'reports/prompt-replay/rebuilt.json',
      sourceRef: 'working-tree',
    }),
  };
});

vi.mock('../prompt/prompt-replay/runner.js', () => ({
  runReplay: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../prompt/prompt-replay/score.js', () => ({
  scoreRun: vi.fn().mockResolvedValue({}),
}));

// A real snowflake — the action reads --owner from raw argv (cac would lose
// precision on a digit-only value), so it has to be present there.
const OWNER = '278863839632818186';

describe('prompt:mine-voice-probes --count validation', () => {
  let cli: ReturnType<typeof cac>;
  let originalArgv: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    originalArgv = process.argv;
    process.argv = ['node', 'ops', 'prompt:mine-voice-probes', '--owner', OWNER];
    cli = cac('test');
    registerPromptCommands(cli);
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  async function runWithCount(count: string): Promise<void> {
    cli.parse(
      [
        'node',
        'test',
        'prompt:mine-voice-probes',
        '--env',
        'dev',
        '--owner',
        OWNER,
        '--count',
        count,
      ],
      { run: false }
    );
    await (cli.runMatchedCommand() as Promise<void>);
  }

  // The defect this closes was silent, not loud: an unvalidated NaN reached
  // pickPersonalities, whose `count < 1` guard is FALSE for NaN, so it fell
  // through to `ranked.slice(0, NaN)` — mining zero personalities and
  // reporting success. A mined run of nothing looks like a mined run.
  it('rejects a non-numeric count instead of silently mining zero personalities', async () => {
    const { mineVoiceProbes } = await import('../prompt/mine-voice-probes.js');

    await expect(runWithCount('abc')).rejects.toThrow('--count must be an integer, got: "abc"');
    expect(mineVoiceProbes).not.toHaveBeenCalled();
  });

  it('rejects a zero count, which would mine nothing by construction', async () => {
    const { mineVoiceProbes } = await import('../prompt/mine-voice-probes.js');

    await expect(runWithCount('0')).rejects.toThrow('--count must be at least 1, got: 0');
    expect(mineVoiceProbes).not.toHaveBeenCalled();
  });

  it('forwards a valid count through to the miner', async () => {
    const { mineVoiceProbes } = await import('../prompt/mine-voice-probes.js');

    await runWithCount('6');

    expect(mineVoiceProbes).toHaveBeenCalledWith(expect.objectContaining({ personalityCount: 6 }));
  });

  it('leaves count undefined when the flag is omitted, so the miner default applies', async () => {
    const { mineVoiceProbes } = await import('../prompt/mine-voice-probes.js');

    cli.parse(['node', 'test', 'prompt:mine-voice-probes', '--env', 'dev', '--owner', OWNER], {
      run: false,
    });
    await (cli.runMatchedCommand() as Promise<void>);

    expect(mineVoiceProbes).toHaveBeenCalledWith(
      expect.objectContaining({ personalityCount: undefined })
    );
  });
});

describe('prompt:replay save --env restriction', () => {
  let cli: ReturnType<typeof cac>;
  let originalArgv: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    originalArgv = process.argv;
    process.argv = ['node', 'ops', 'prompt:replay', 'save', '--owner', OWNER];
    cli = cac('test');
    registerPromptCommands(cli);
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  async function runSaveWithEnv(env: string): Promise<void> {
    cli.parse(['node', 'test', 'prompt:replay', 'save', '--env', env, '--owner', OWNER], {
      run: false,
    });
    await (cli.runMatchedCommand() as Promise<void>);
  }

  // Prod mining was never in scope: the sample carries real conversation
  // content, and a prod-shaped URL in a local replay run would be a paid
  // surprise. The refusal names the flag so the fix is obvious.
  it('refuses --env prod, naming the flag, before any mining runs', async () => {
    await expect(runSaveWithEnv('prod')).rejects.toThrow(/--env prod/);
    const { saveReplaySample } = await import('../prompt/prompt-replay/save.js');
    expect(saveReplaySample).not.toHaveBeenCalled();
  });

  it('refuses an unknown env value the same way', async () => {
    await expect(runSaveWithEnv('staging')).rejects.toThrow(/--env staging/);
    const { saveReplaySample } = await import('../prompt/prompt-replay/save.js');
    expect(saveReplaySample).not.toHaveBeenCalled();
  });

  it('allows --env dev and --env local through to the miner', async () => {
    await runSaveWithEnv('dev');
    await runSaveWithEnv('local');
    const { saveReplaySample } = await import('../prompt/prompt-replay/save.js');
    expect(saveReplaySample).toHaveBeenCalledTimes(2);
    expect(saveReplaySample).toHaveBeenLastCalledWith(expect.objectContaining({ env: 'local' }));
  });

  it('reads --out through raw argv so an all-digit value stays a string', async () => {
    cli.parse(
      [
        'node',
        'test',
        'prompt:replay',
        'save',
        '--env',
        'dev',
        '--owner',
        OWNER,
        '--out',
        '001.json',
      ],
      {
        run: false,
      }
    );
    process.argv = [
      'node',
      'ops',
      'prompt:replay',
      'save',
      '--env',
      'dev',
      '--owner',
      OWNER,
      '--out',
      '001.json',
    ];
    await (cli.runMatchedCommand() as Promise<void>);
    const { saveReplaySample } = await import('../prompt/prompt-replay/save.js');
    expect(saveReplaySample).toHaveBeenCalledWith(expect.objectContaining({ outPath: '001.json' }));
  });
});

describe('prompt:replay user-text string flags read raw argv (no cac number coercion)', () => {
  let cli: ReturnType<typeof cac>;
  let originalArgv: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    originalArgv = process.argv;
    cli = cac('test');
    registerPromptCommands(cli);
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  // cac/mri coerces a digit-only flag value to Number at tokenize time: an
  // all-digit --label 001 would arrive as 1 and name the wrong run dir
  // (run-1). Every user-text string flag reads from raw argv instead.
  it('an all-digit --label arrives as the string "001", not the number 1', async () => {
    const argv = ['node', 'test', 'prompt:replay', 'run', '--sample', 's.json', '--label', '001'];
    process.argv = ['node', 'ops', 'prompt:replay', 'run', '--sample', 's.json', '--label', '001'];
    cli.parse(argv, { run: false });
    await (cli.runMatchedCommand() as Promise<void>);
    const { runReplay } = await import('../prompt/prompt-replay/runner.js');
    expect(runReplay).toHaveBeenCalledWith(expect.objectContaining({ label: '001' }));
  });

  it('run passes --sample/--variants/--model through verbatim from raw argv', async () => {
    const argv = [
      'node',
      'test',
      'prompt:replay',
      'run',
      '--sample',
      '111.json',
      '--variants',
      '222.json',
      '--model',
      '333',
      '--label',
      '444',
    ];
    process.argv = argv;
    cli.parse(argv, { run: false });
    await (cli.runMatchedCommand() as Promise<void>);
    const { runReplay } = await import('../prompt/prompt-replay/runner.js');
    expect(runReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        samplePath: '111.json',
        variantsPath: '222.json',
        model: '333',
        label: '444',
      })
    );
  });

  it('score passes --patterns/--judge-question/--judge-model/--label through verbatim', async () => {
    const argv = [
      'node',
      'test',
      'prompt:replay',
      'score',
      '--label',
      '123',
      '--patterns',
      '456.json',
      '--judge-question',
      '789',
      '--judge-model',
      '321',
    ];
    process.argv = argv;
    cli.parse(argv, { run: false });
    await (cli.runMatchedCommand() as Promise<void>);
    const { scoreRun } = await import('../prompt/prompt-replay/score.js');
    expect(scoreRun).toHaveBeenCalledWith(
      expect.objectContaining({
        label: '123',
        patternsPath: '456.json',
        judgeQuestion: '789',
        judgeModel: '321',
      })
    );
  });
});

describe('prompt:replay rebuild validation & raw-argv forwarding', () => {
  let cli: ReturnType<typeof cac>;
  let originalArgv: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    originalArgv = process.argv;
    cli = cac('test');
    registerPromptCommands(cli);
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  async function runRebuildArgv(args: string[]): Promise<void> {
    const argv = ['node', 'test', 'prompt:replay', 'rebuild', ...args];
    process.argv = argv;
    cli.parse(argv, { run: false });
    await (cli.runMatchedCommand() as Promise<void>);
  }

  it('refuses --env prod and unknown envs before calling rebuildReplaySample', async () => {
    const { rebuildReplaySample } = await import('../prompt/prompt-replay/rebuild.js');
    await expect(runRebuildArgv(['--env', 'prod', '--owner', OWNER])).rejects.toThrow(/--env prod/);
    await expect(runRebuildArgv(['--env', 'staging', '--owner', OWNER])).rejects.toThrow(
      /--env staging/
    );
    expect(rebuildReplaySample).not.toHaveBeenCalled();
  });

  it('rejects missing --owner', async () => {
    const { rebuildReplaySample } = await import('../prompt/prompt-replay/rebuild.js');
    await expect(runRebuildArgv(['--env', 'dev'])).rejects.toThrow(/--owner is required/);
    expect(rebuildReplaySample).not.toHaveBeenCalled();
  });

  it('rejects invalid --real-messages values', async () => {
    const { rebuildReplaySample } = await import('../prompt/prompt-replay/rebuild.js');
    await expect(
      runRebuildArgv(['--env', 'dev', '--owner', OWNER, '--real-messages', 'invalid'])
    ).rejects.toThrow(/--real-messages must be auto \| true \| false/);
    expect(rebuildReplaySample).not.toHaveBeenCalled();
  });

  it('forwards raw-argv flags verbatim including digit-only refs/paths and boolean toggles', async () => {
    const { rebuildReplaySample } = await import('../prompt/prompt-replay/rebuild.js');
    await runRebuildArgv([
      '--env',
      'dev',
      '--owner',
      OWNER,
      '--from-sample',
      '001.json',
      '--ref',
      '1234567',
      '--out',
      'reports/prompt-replay/002.json',
      '--parity-out',
      'reports/prompt-replay/003.json',
      '--personalities',
      'lyra, orion',
      '--real-messages',
      'true',
      '--days',
      '45',
      '--limit',
      '10',
      '--omit-enrichments',
      '--skip-embeddings',
    ]);

    expect(rebuildReplaySample).toHaveBeenCalledWith({
      env: 'dev',
      ownerDiscordId: OWNER,
      fromSamplePath: '001.json',
      days: 45,
      personalities: ['lyra', 'orion'],
      limit: 10,
      realMessages: 'true',
      omitEnrichments: true,
      skipEmbeddings: true,
      ref: '1234567',
      outPath: 'reports/prompt-replay/002.json',
      parityOutPath: 'reports/prompt-replay/003.json',
    });
  });
});
