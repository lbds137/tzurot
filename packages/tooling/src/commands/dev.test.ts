import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cac } from 'cac';

import { registerDevCommands } from './dev.js';

vi.mock('../dev/stale-debug-audit.js', () => ({
  runStaleDebugAudit: vi.fn(),
}));

vi.mock('../dev/unit-closeout.js', () => ({
  unitCloseout: vi.fn(() => ({ ok: true, lines: [] })),
}));

vi.mock('../dev/worktree-transfer.js', () => ({
  transferWorktree: vi.fn(() => ({ ok: true, stat: '' })),
}));

vi.mock('../dev/tracker-commit.js', () => ({
  trackerCommit: vi.fn(() => ({ ok: true })),
}));

vi.mock('../dev/eval-cosine.js', () => ({
  runEvalCosine: vi.fn(async () => []),
}));

describe('--trailer passthrough to the commit seam', () => {
  let cli: ReturnType<typeof cac>;

  beforeEach(() => {
    vi.clearAllMocks();
    cli = cac('test');
    registerDevCommands(cli);
  });

  // unit:closeout reads --sha from process.argv, so its args must be there.
  async function run(...args: string[]): Promise<void> {
    const priorArgv = process.argv;
    process.argv = ['node', 'test', ...args];
    try {
      cli.parse(process.argv, { run: false });
      await (cli.runMatchedCommand() as Promise<void>);
    } finally {
      process.argv = priorArgv;
    }
  }

  it('passes the trimmed --trailer to unitCloseout', async () => {
    const { unitCloseout } = await import('../dev/unit-closeout.js');

    await run(
      'unit:closeout',
      'TASK-1',
      '--pr',
      '5',
      '--sha',
      'abc1234',
      '--trailer',
      '  Co-Authored-By: Test Session <test@example.com>  '
    );

    expect(unitCloseout).toHaveBeenCalledWith(
      expect.objectContaining({ trailer: 'Co-Authored-By: Test Session <test@example.com>' })
    );
  });

  it('passes the trimmed --trailer to trackerCommit', async () => {
    const { trackerCommit } = await import('../dev/tracker-commit.js');

    await run(
      'tracker:commit',
      '--subject',
      'docs(backlog): file TASK-1',
      '--trailer',
      '  Co-Authored-By: Test Session <test@example.com>  '
    );

    expect(trackerCommit).toHaveBeenCalledWith({
      subject: 'docs(backlog): file TASK-1',
      trailer: 'Co-Authored-By: Test Session <test@example.com>',
    });
  });

  it('refuses a blank --trailer on unit:closeout before the commit seam', async () => {
    const { unitCloseout } = await import('../dev/unit-closeout.js');

    await expect(
      run('unit:closeout', 'TASK-1', '--pr', '5', '--sha', 'abc1234', '--trailer', '   ')
    ).rejects.toThrow(/^--trailer <line> must not be empty when passed$/);
    expect(unitCloseout).not.toHaveBeenCalled();
  });

  // cac refuses a bare flag inside runMatchedCommand (the .option() declaration
  // is what makes it do so), before the action runs.
  it('refuses a bare --trailer on unit:closeout before the commit seam', async () => {
    const { unitCloseout } = await import('../dev/unit-closeout.js');

    await expect(
      run('unit:closeout', 'TASK-1', '--pr', '5', '--sha', 'abc1234', '--trailer')
    ).rejects.toThrow(/value is missing/);
    expect(unitCloseout).not.toHaveBeenCalled();
  });

  it('passes trailer: undefined to unitCloseout when --trailer is absent', async () => {
    const { unitCloseout } = await import('../dev/unit-closeout.js');

    await run('unit:closeout', 'TASK-1', '--pr', '5', '--sha', 'abc1234');

    expect(unitCloseout).toHaveBeenCalledWith(expect.objectContaining({ trailer: undefined }));
  });

  it('refuses a blank --trailer on tracker:commit before the commit seam', async () => {
    const { trackerCommit } = await import('../dev/tracker-commit.js');

    await expect(
      run('tracker:commit', '--subject', 'docs(backlog): file TASK-1', '--trailer', '   ')
    ).rejects.toThrow(/^--trailer <line> must not be empty when passed$/);
    expect(trackerCommit).not.toHaveBeenCalled();
  });

  it('refuses a bare --trailer on tracker:commit before the commit seam', async () => {
    const { trackerCommit } = await import('../dev/tracker-commit.js');

    await expect(
      run('tracker:commit', '--subject', 'docs(backlog): file TASK-1', '--trailer')
    ).rejects.toThrow(/value is missing/);
    expect(trackerCommit).not.toHaveBeenCalled();
  });

  it('passes trailer: undefined to trackerCommit when --trailer is absent', async () => {
    const { trackerCommit } = await import('../dev/tracker-commit.js');

    await run('tracker:commit', '--subject', 'docs(backlog): file TASK-1');

    expect(trackerCommit).toHaveBeenCalledWith({
      subject: 'docs(backlog): file TASK-1',
      trailer: undefined,
    });
  });
});

describe('dev:stale-debug --max-age-days validation', () => {
  let cli: ReturnType<typeof cac>;

  beforeEach(() => {
    vi.clearAllMocks();
    cli = cac('test');
    registerDevCommands(cli);
  });

  async function run(...args: string[]): Promise<void> {
    cli.parse(['node', 'test', 'dev:stale-debug', ...args], { run: false });
    await (cli.runMatchedCommand() as Promise<void>);
  }

  // Defense in depth rather than a gap-closer: runStaleDebugAudit already
  // rejects a non-finite maxAgeDays. This pins that the CLI layer refuses
  // first, so the operator gets a flag-named message instead of one about an
  // internal argument.
  it('rejects a non-integer max-age-days at the CLI layer', async () => {
    const { runStaleDebugAudit } = await import('../dev/stale-debug-audit.js');

    await expect(run('--max-age-days', 'abc')).rejects.toThrow(
      '--max-age-days must be an integer, got: "abc"'
    );
    expect(runStaleDebugAudit).not.toHaveBeenCalled();
  });

  it('forwards a valid max-age-days to the audit', async () => {
    const { runStaleDebugAudit } = await import('../dev/stale-debug-audit.js');

    await run('--max-age-days', '30');

    expect(runStaleDebugAudit).toHaveBeenCalledWith(expect.objectContaining({ maxAgeDays: 30 }));
  });

  it('leaves max-age-days undefined when omitted, so the audit default applies', async () => {
    const { runStaleDebugAudit } = await import('../dev/stale-debug-audit.js');

    await run();

    expect(runStaleDebugAudit).toHaveBeenCalledWith(
      expect.objectContaining({ maxAgeDays: undefined })
    );
  });
});

// cac (via mri) number-coerces an all-digit option value at tokenize time, so
// a SHA like `1234567` arrives as a Number on `options.sha`/`options.base`
// rather than a string — the same class the snowflake-flag helper exists
// for. `unit:closeout` and `worktree:transfer` read these two flags from raw
// argv instead, mirroring `gh:ci-gate`'s `--sha` handling.
describe('unit:closeout / worktree:transfer --sha and --base raw-argv parsing', () => {
  let cli: ReturnType<typeof cac>;

  beforeEach(() => {
    vi.clearAllMocks();
    cli = cac('test');
    registerDevCommands(cli);
  });

  // `rawOptionValue` reads `process.argv` directly (not cac's parsed
  // options), so the args under test must actually BE `process.argv` while
  // the command runs — the same seam `gh:ci-gate`'s own test covers.
  async function run(...args: string[]): Promise<void> {
    const priorArgv = process.argv;
    process.argv = ['node', 'test', ...args];
    try {
      cli.parse(process.argv, { run: false });
      await (cli.runMatchedCommand() as Promise<void>);
    } finally {
      process.argv = priorArgv;
    }
  }

  it('reaches unitCloseout with an all-digit --sha as a string, no throw', async () => {
    const { unitCloseout } = await import('../dev/unit-closeout.js');

    await run('unit:closeout', 'TASK-1', '--pr', '5', '--sha', '1234567');

    expect(unitCloseout).toHaveBeenCalledWith(expect.objectContaining({ sha: '1234567' }));
  });

  it('reaches transferWorktree with an all-digit --base as a string', async () => {
    const { transferWorktree } = await import('../dev/worktree-transfer.js');

    await run('worktree:transfer', '.claude/worktrees/agent-xyz', '--base', '1234567');

    expect(transferWorktree).toHaveBeenCalledWith(expect.objectContaining({ base: '1234567' }));
  });

  it('still raises UsageError on a malformed --sha', async () => {
    const { unitCloseout } = await import('../dev/unit-closeout.js');

    await expect(run('unit:closeout', 'TASK-1', '--pr', '5', '--sha', 'xyz')).rejects.toThrow(
      '--sha must be a 7–40 character hex commit SHA'
    );
    expect(unitCloseout).not.toHaveBeenCalled();
  });

  it('still raises UsageError on an empty --sha', async () => {
    const { unitCloseout } = await import('../dev/unit-closeout.js');

    await expect(run('unit:closeout', 'TASK-1', '--pr', '5', '--sha', '')).rejects.toThrow(
      '--sha <merge-sha> is required'
    );
    expect(unitCloseout).not.toHaveBeenCalled();
  });
});

describe('dev:eval-cosine CLI option parsing', () => {
  let cli: ReturnType<typeof cac>;

  beforeEach(() => {
    vi.clearAllMocks();
    cli = cac('test');
    registerDevCommands(cli);
  });

  async function run(...args: string[]): Promise<void> {
    cli.parse(['node', 'test', 'dev:eval-cosine', ...args], { run: false });
    await (cli.runMatchedCommand() as Promise<void>);
  }

  it('forwards positional pair arguments with undefined threshold when omitted', async () => {
    const { runEvalCosine } = await import('../dev/eval-cosine.js');

    await run('Alice has a cat', 'Alice owns a cat');

    expect(runEvalCosine).toHaveBeenCalledWith({
      a: 'Alice has a cat',
      b: 'Alice owns a cat',
      file: undefined,
      stdin: undefined,
      threshold: undefined,
      json: undefined,
    });
  });

  it('forwards --file, --json, and valid numeric/string --threshold values', async () => {
    const { runEvalCosine } = await import('../dev/eval-cosine.js');

    await run('--file', 'pairs.json', '--threshold', '0.8', '--json');
    expect(runEvalCosine).toHaveBeenLastCalledWith({
      a: undefined,
      b: undefined,
      file: 'pairs.json',
      stdin: undefined,
      threshold: 0.8,
      json: true,
    });

    await run('a', 'b', '--threshold', '1');
    expect(runEvalCosine).toHaveBeenLastCalledWith(expect.objectContaining({ threshold: 1 }));

    await run('a', 'b', '--threshold', '.75');
    expect(runEvalCosine).toHaveBeenLastCalledWith(expect.objectContaining({ threshold: 0.75 }));

    // Leading/trailing whitespace keeps the raw value as a string past cac/mri coercion.
    await run('a', 'b', '--threshold', ' 0.85 ');
    expect(runEvalCosine).toHaveBeenLastCalledWith(expect.objectContaining({ threshold: 0.85 }));
  });

  it('forwards --stdin as stdin: true to runEvalCosine', async () => {
    const { runEvalCosine } = await import('../dev/eval-cosine.js');

    await run('--stdin');

    expect(runEvalCosine).toHaveBeenCalledWith({
      a: undefined,
      b: undefined,
      file: undefined,
      stdin: true,
      threshold: undefined,
      json: undefined,
    });
  });

  it.each([
    ['zero', ['--threshold', '0']],
    ['negative', ['--threshold=-0.5']],
    ['greater than one', ['--threshold', '1.5']],
    ['NaN', ['--threshold', 'NaN']],
    ['Infinity', ['--threshold', 'Infinity']],
    ['trailing garbage', ['--threshold', '0.8abc']],
    ['empty string', ['--threshold', '']],
    ['whitespace only', ['--threshold', '   ']],
  ])('rejects invalid --threshold (%s) before calling runEvalCosine', async (_label, flags) => {
    const { runEvalCosine } = await import('../dev/eval-cosine.js');

    await expect(run('a', 'b', ...flags)).rejects.toThrow(/--threshold must be/);
    expect(runEvalCosine).not.toHaveBeenCalled();
  });
});
