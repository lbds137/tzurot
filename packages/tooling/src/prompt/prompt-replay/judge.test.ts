import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
}));

const mockedExec = vi.mocked(execFileSync);

// Import AFTER the mock so the module binding captures the vi.mock version.
import {
  aggregateJudgments,
  BASE_FLOOR_SUFFIX,
  execJudgeFn,
  isBaseFloorKey,
  judgeSummaries,
  mulberry32,
  questionHash,
  runJudgeSet,
} from './judge.js';
import type { JudgeFn } from './judge.js';
import type { JudgeRow, ReplayMessage, RunRow, SampleFile } from './types.js';

let workDir: string;

interface PairSpec {
  key: string;
  turnIdx: number;
  turnId: string;
  xArm: string;
  yArm: string;
  replyX: string;
  replyY: string;
  messages: ReplayMessage[];
}

function pairSpec(
  key: string,
  turnIdx: number,
  replyX: string,
  replyY: string,
  xArm = 'base',
  yArm = 'variant:calm'
): PairSpec {
  return {
    key,
    turnIdx,
    turnId: `req-${turnIdx}`,
    xArm,
    yArm,
    replyX,
    replyY,
    messages: [
      { role: 'system', content: 'PREAMBLE <character name="Lilith">CARD TEXT</character> TAIL' },
      { role: 'user', content: 'the trigger turn' },
    ],
  };
}

function runRow(key: string, content: string, arm: string, rep = 0): RunRow {
  return {
    key,
    turnIdx: Number(key.split(':')[0]),
    turnId: `req-${key.split(':')[0]}`,
    arm,
    rep,
    ok: true,
    content,
  };
}

const MESSAGES: ReplayMessage[] = [
  { role: 'system', content: 'PREAMBLE <character name="Lilith">CARD TEXT</character> TAIL' },
  { role: 'user', content: 'the trigger turn' },
];

function verdictText(pick: string): string {
  return JSON.stringify({ a: 4, b: 3, pick, why: 'w' });
}

/** A judge result wrapped in the stream-event array this claude version prints. */
const RESULT_ARRAY = (text: string): string =>
  JSON.stringify([
    { type: 'system', subtype: 'init' },
    { type: 'result', result: text },
  ]);

const JUDGE_SYSTEM = 'JUDGE SYSTEM PROMPT';
const JUDGE_MODEL = 'glm-5.3';
const QUESTION_HASH = questionHash('JUDGE QUESTION');

beforeEach(() => {
  vi.clearAllMocks();
  workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-judge-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workDir, { recursive: true, force: true });
});

describe('execJudgeFn — the claude subprocess seam', () => {
  it('spawns claude with the exact headless flags, prompt on stdin, and the guard options', () => {
    // The judge child must not inherit the parent's ANTHROPIC_* env — plant a
    // marker and a survivor and assert both sides of the split.
    const prevKey = process.env['ANTHROPIC_API_KEY'];
    process.env['ANTHROPIC_API_KEY'] = 'must-not-reach-the-judge-child';
    try {
      mockedExec.mockReturnValueOnce(RESULT_ARRAY(verdictText('A')));

      const out = execJudgeFn({
        input: 'PROMPT PAYLOAD',
        system: JUDGE_SYSTEM,
        model: JUDGE_MODEL,
      });

      expect(mockedExec).toHaveBeenCalledTimes(1);
      const [cmd, args, opts] = mockedExec.mock.calls[0] as unknown as [
        string,
        string[],
        { env: Record<string, string | undefined> } & Record<string, unknown>,
      ];
      expect(cmd).toBe('claude');
      expect(args).toEqual([
        '-p',
        '--model',
        JUDGE_MODEL,
        '--tools',
        '',
        '--strict-mcp-config',
        '--setting-sources',
        '',
        '--no-session-persistence',
        '-n',
        'headless prompt-replay judge',
        '--output-format',
        'json',
        '--system-prompt',
        JUDGE_SYSTEM,
      ]);
      expect(opts).toMatchObject({
        input: 'PROMPT PAYLOAD',
        encoding: 'utf-8',
        cwd: '/tmp',
        timeout: 300_000,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const envKeys = Object.keys(opts.env);
      expect(envKeys.some(key => key.startsWith('ANTHROPIC_'))).toBe(false);
      expect(opts.env['ANTHROPIC_API_KEY']).toBeUndefined();
      // A non-ANTHROPIC var survives the strip.
      expect(opts.env['PATH']).toBeDefined();
      expect(out).toEqual({ resultText: verdictText('A') });
    } finally {
      if (prevKey === undefined) {
        delete process.env['ANTHROPIC_API_KEY'];
      } else {
        process.env['ANTHROPIC_API_KEY'] = prevKey;
      }
    }
  });

  it('parses the result string out of a stream-event array envelope', () => {
    mockedExec.mockReturnValueOnce(RESULT_ARRAY('VERDICT TEXT'));
    expect(execJudgeFn({ input: 'p', system: 's', model: 'm' }).resultText).toBe('VERDICT TEXT');
  });

  it('parses the older envelope shape — a bare result object', () => {
    mockedExec.mockReturnValueOnce(JSON.stringify({ result: 'OLD SHAPE' }));
    expect(execJudgeFn({ input: 'p', system: 's', model: 'm' }).resultText).toBe('OLD SHAPE');
  });

  it('a non-string result yields an empty string, not a crash', () => {
    mockedExec.mockReturnValueOnce(JSON.stringify([{ type: 'result', result: 42 }]));
    expect(execJudgeFn({ input: 'p', system: 's', model: 'm' }).resultText).toBe('');
  });

  it('malformed JSON on stdout throws to the caller', () => {
    mockedExec.mockReturnValueOnce('not json at all');
    expect(() => execJudgeFn({ input: 'p', system: 's', model: 'm' })).toThrow();
  });
});

describe('runJudgeSet — blind order, resume, failure shape', () => {
  function judgeCapture(): { fn: JudgeFn; prompts: string[] } {
    const prompts: string[] = [];
    const fn: JudgeFn = vi.fn(deps => {
      prompts.push(deps.input);
      return { resultText: verdictText('A') };
    });
    return { fn, prompts };
  }

  function spyConsole(): string[] {
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => void printed.push(args.map(a => String(a)).join(' '))
    );
    return printed;
  }

  const outFile = (): string => join(workDir, 'judgments.jsonl');

  it('presents B,A swapped for xFirst=false and labels the row with the stored order', () => {
    // Probed: mulberry32(1) → 0.627 (xFirst=false), then 0.0027 (xFirst=true) —
    // seed 1 exercises BOTH presentation orders in one two-pair run.
    const { fn, prompts } = judgeCapture();
    const printed = spyConsole();
    const appended = runJudgeSet(
      [
        pairSpec('0:base:variant:calm', 0, 'REPLY_X0', 'REPLY_Y0'),
        pairSpec('1:base:variant:calm', 1, 'REPLY_X1', 'REPLY_Y1'),
      ],
      {
        system: JUDGE_SYSTEM,
        model: JUDGE_MODEL,
        questionHash: QUESTION_HASH,
        outFile: outFile(),
        rand: mulberry32(1),
        judgeFn: fn,
      }
    );

    expect(appended).toBe(2);
    expect(prompts).toHaveLength(2);
    // The judge must stay blind: the pair ordered xFirst=false shows REPLY_Y
    // as reply_A; the pair ordered xFirst=true shows REPLY_X there.
    const rows = readFileSync(outFile(), 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as JudgeRow);
    for (const row of rows) {
      // The turn index makes each pair's reply tokens unique across prompts.
      const shownA = `REPLY_${row.xFirst ? 'X' : 'Y'}${row.turnIdx}`;
      const shownB = `REPLY_${row.xFirst ? 'Y' : 'X'}${row.turnIdx}`;
      const prompt = prompts.find(p => p.includes(`REPLY_X${row.turnIdx}`));
      expect(prompt).toBeDefined();
      expect(prompt).toContain(`<reply_A>\n${shownA}\n</reply_A>`);
      expect(prompt).toContain(`<reply_B>\n${shownB}\n</reply_B>`);
    }
    // pick "A" → winner = xFirst ? xArm : yArm — the stored order decides
    // where the win lands.
    expect(rows.map(r => r.winner)).toEqual(rows.map(r => (r.xFirst ? 'base' : 'variant:calm')));
    // The console carries the verdict only — never the reply text.
    expect(printed.join('\n')).not.toContain('REPLY_X');
    expect(printed.join('\n')).not.toContain('REPLY_Y');
  });

  it('a judge that always fails records an error row after one retry', () => {
    const printed = spyConsole();
    const fn: JudgeFn = vi.fn(() => {
      throw new Error('Command failed: claude timed out');
    });
    const appended = runJudgeSet([pairSpec('0:base:variant:calm', 0, 'REPLY_X', 'REPLY_Y')], {
      system: JUDGE_SYSTEM,
      model: JUDGE_MODEL,
      questionHash: QUESTION_HASH,
      outFile: outFile(),
      rand: mulberry32(0),
      judgeFn: fn,
    });

    expect(appended).toBe(1); // the error row is still appended
    expect(fn).toHaveBeenCalledTimes(2); // one retry
    const rows = readFileSync(outFile(), 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as JudgeRow);
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toBe('Command failed: claude timed out');
    expect(rows[0].winner).toBeUndefined();
    expect(rows[0].scoreX).toBeUndefined();
    expect(printed.join('\n')).toContain('Command failed: claude timed out');
  });

  it('resume skips keys already judged under the SAME question hash and judge model', () => {
    const existing: JudgeRow = {
      key: '0:base:variant:calm',
      turnIdx: 0,
      turnId: 'req-0',
      xArm: 'base',
      yArm: 'variant:calm',
      xFirst: true,
      winner: 'base',
      questionHash: QUESTION_HASH,
      judgeModel: JUDGE_MODEL,
    };
    writeFileSync(outFile(), `${JSON.stringify(existing)}\n`);
    chmodSync(outFile(), 0o600);
    const { fn, prompts } = judgeCapture();

    const appended = runJudgeSet(
      [
        pairSpec('0:base:variant:calm', 0, 'REPLY_X0', 'REPLY_Y0'),
        pairSpec('1:base:variant:calm', 1, 'REPLY_X1', 'REPLY_Y1'),
      ],
      {
        system: JUDGE_SYSTEM,
        model: JUDGE_MODEL,
        questionHash: QUESTION_HASH,
        outFile: outFile(),
        rand: mulberry32(0),
        judgeFn: fn,
      }
    );

    expect(appended).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('REPLY_X1');
    const keys = readFileSync(outFile(), 'utf-8')
      .trim()
      .split('\n')
      .map(line => (JSON.parse(line) as JudgeRow).key);
    expect(keys).toEqual(['0:base:variant:calm', '1:base:variant:calm']);
  });

  it('a key judged under a DIFFERENT question hash is re-judged, not skipped', () => {
    // The cache must be per-question: a re-score with a new --judge-question
    // that silently skipped judged keys would reprint the OLD question's
    // verdicts as the new one's.
    const existing: JudgeRow = {
      key: '0:base:variant:calm',
      turnIdx: 0,
      turnId: 'req-0',
      xArm: 'base',
      yArm: 'variant:calm',
      xFirst: true,
      winner: 'base',
      questionHash: 'a-different-hash',
      judgeModel: JUDGE_MODEL,
    };
    writeFileSync(outFile(), `${JSON.stringify(existing)}\n`);
    chmodSync(outFile(), 0o600);
    const { fn } = judgeCapture();

    const appended = runJudgeSet([pairSpec('0:base:variant:calm', 0, 'REPLY_X0', 'REPLY_Y0')], {
      system: JUDGE_SYSTEM,
      model: JUDGE_MODEL,
      questionHash: QUESTION_HASH,
      outFile: outFile(),
      rand: mulberry32(0),
      judgeFn: fn,
    });

    expect(appended).toBe(1);
    expect(fn).toHaveBeenCalledTimes(1);
    const rows = readFileSync(outFile(), 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as JudgeRow);
    expect(rows).toHaveLength(2);
    // The re-judged row (last) carries the CURRENT question's hash; the old
    // row keeps its own.
    expect(rows[0]?.questionHash).toBe('a-different-hash');
    expect(rows[1]?.questionHash).toBe(QUESTION_HASH);
  });

  it('a key judged under a DIFFERENT judge model is re-judged, not skipped', () => {
    const existing: JudgeRow = {
      key: '0:base:variant:calm',
      turnIdx: 0,
      turnId: 'req-0',
      xArm: 'base',
      yArm: 'variant:calm',
      xFirst: true,
      winner: 'base',
      questionHash: QUESTION_HASH,
      judgeModel: 'a-different-model',
    };
    writeFileSync(outFile(), `${JSON.stringify(existing)}\n`);
    chmodSync(outFile(), 0o600);
    const { fn } = judgeCapture();

    const appended = runJudgeSet([pairSpec('0:base:variant:calm', 0, 'REPLY_X0', 'REPLY_Y0')], {
      system: JUDGE_SYSTEM,
      model: JUDGE_MODEL,
      questionHash: QUESTION_HASH,
      outFile: outFile(),
      rand: mulberry32(0),
      judgeFn: fn,
    });

    expect(appended).toBe(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('an error row under the same question hash does not count as judged', () => {
    // Error rows keep their key available for the retry on resume — the hash
    // filter must not accidentally absorb them.
    const existing: JudgeRow = {
      key: '0:base:variant:calm',
      turnIdx: 0,
      turnId: 'req-0',
      xArm: 'base',
      yArm: 'variant:calm',
      xFirst: true,
      questionHash: QUESTION_HASH,
      judgeModel: JUDGE_MODEL,
      error: 'judge exploded',
    };
    writeFileSync(outFile(), `${JSON.stringify(existing)}\n`);
    chmodSync(outFile(), 0o600);
    const { fn } = judgeCapture();

    const appended = runJudgeSet([pairSpec('0:base:variant:calm', 0, 'REPLY_X', 'REPLY_Y')], {
      system: JUDGE_SYSTEM,
      model: JUDGE_MODEL,
      questionHash: QUESTION_HASH,
      outFile: outFile(),
      rand: mulberry32(0),
      judgeFn: fn,
    });

    expect(appended).toBe(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('appending to a judgments file with a truncated tail repairs it first — every line re-parses, on a second append too', () => {
    // F1's judgments variant: a run killed mid-verdict-append leaves an
    // unterminated line; without the repair the next verdict glues onto the
    // fragment into one malformed line (silently dropped as the tail, fatal
    // mid-file after any later append).
    const existing: JudgeRow = {
      key: '0:base:variant:calm',
      turnIdx: 0,
      turnId: 'req-0',
      xArm: 'base',
      yArm: 'variant:calm',
      xFirst: true,
      winner: 'base',
      questionHash: QUESTION_HASH,
      judgeModel: JUDGE_MODEL,
    };
    const file = outFile();
    writeFileSync(file, `${JSON.stringify(existing)}\n{"key":"1:base:vari`);
    chmodSync(file, 0o600);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { fn } = judgeCapture();

    // Key 0 is already judged under this question+model; the append lands on key 1.
    runJudgeSet([pairSpec('1:base:variant:calm', 1, 'REPLY_X1', 'REPLY_Y1')], {
      system: JUDGE_SYSTEM,
      model: JUDGE_MODEL,
      questionHash: QUESTION_HASH,
      outFile: file,
      rand: mulberry32(0),
      judgeFn: fn,
    });
    const parseAll = (): JudgeRow[] =>
      readFileSync(file, 'utf-8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as JudgeRow);
    const firstAppend = parseAll();
    expect(firstAppend).toHaveLength(2);
    expect(firstAppend.map(r => r.key)).toEqual(['0:base:variant:calm', '1:base:variant:calm']);

    // A second append (the next resume) must still find a clean line boundary.
    runJudgeSet([pairSpec('2:base:variant:calm', 2, 'REPLY_X2', 'REPLY_Y2')], {
      system: JUDGE_SYSTEM,
      model: JUDGE_MODEL,
      questionHash: QUESTION_HASH,
      outFile: file,
      rand: mulberry32(0),
      judgeFn: fn,
    });
    expect(parseAll()).toHaveLength(3);
  });

  it('questionHash is a stable digest of the question text', () => {
    expect(questionHash('Which stays in voice?')).toBe(questionHash('Which stays in voice?'));
    expect(questionHash('Which stays in voice?')).not.toBe(questionHash('Which is funnier?'));
    expect(questionHash('Which stays in voice?')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('aggregateJudgments — the base-floor suffix filter', () => {
  function writeRows(rows: JudgeRow[]): void {
    const file = join(workDir, 'judgments.jsonl');
    writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    chmodSync(file, 0o600);
  }

  function row(key: string, winner: string | undefined, error?: string): JudgeRow {
    return {
      key,
      turnIdx: Number(key.split(':')[0]),
      turnId: `req-${key.split(':')[0]}`,
      xArm: 'base',
      yArm: 'variant:calm',
      xFirst: true,
      winner,
      questionHash: QUESTION_HASH,
      judgeModel: JUDGE_MODEL,
      error,
    };
  }

  it('isBaseFloorKey matches only the bare suffix', () => {
    expect(isBaseFloorKey(`0:base:base2${BASE_FLOOR_SUFFIX}`)).toBe(true);
    expect(isBaseFloorKey('0:base:variant:calm')).toBe(false);
  });

  it('a base-floor key is a no-op in the main summary; the same row with a real key counts', () => {
    // Same verdict content, two keys — only the key differs, so the filter's
    // behavior is pinned against its sibling rather than assumed.
    writeRows([
      row(`0:base:base2${BASE_FLOOR_SUFFIX}`, 'base'),
      row('0:base:variant:calm', 'base'),
    ]);

    const main = aggregateJudgments(
      join(workDir, 'judgments.jsonl'),
      key => !isBaseFloorKey(key),
      QUESTION_HASH,
      JUDGE_MODEL
    );
    const floor = aggregateJudgments(
      join(workDir, 'judgments.jsonl'),
      isBaseFloorKey,
      QUESTION_HASH,
      JUDGE_MODEL
    );

    expect(main).toEqual({ wins: { base: 1 }, ties: 0, errors: 0 });
    expect(floor).toEqual({ wins: { base: 1 }, ties: 0, errors: 0 });
  });

  it('a re-score counts error rows in the matching summary and skips non-matching keys', () => {
    writeRows([
      row(`0:base:base2${BASE_FLOOR_SUFFIX}`, undefined, 'judge exploded'),
      row('0:base:variant:calm', 'tie'),
      row('1:base:variant:calm', undefined, 'judge exploded'),
    ]);

    const main = aggregateJudgments(
      join(workDir, 'judgments.jsonl'),
      key => !isBaseFloorKey(key),
      QUESTION_HASH,
      JUDGE_MODEL
    );
    const floor = aggregateJudgments(
      join(workDir, 'judgments.jsonl'),
      isBaseFloorKey,
      QUESTION_HASH,
      JUDGE_MODEL
    );

    expect(main).toEqual({ wins: {}, ties: 1, errors: 1 });
    expect(floor).toEqual({ wins: {}, ties: 0, errors: 1 });
  });

  it('a retried-then-succeeded key counts ONCE — the old error row drops, the win counts', () => {
    // Re-score sequence for one key: the first pass appended an error row, the
    // resume judged the same key again and appended a success row. errors must
    // be 0 for that key, the win counted once, and wins+errors == the pair
    // count (2 distinct keys).
    writeRows([
      row('0:base:variant:calm', undefined, 'judge exploded'),
      row('0:base:variant:calm', 'base'),
      row('1:base:variant:calm', undefined, 'judge exploded'),
    ]);

    const main = aggregateJudgments(
      join(workDir, 'judgments.jsonl'),
      key => !isBaseFloorKey(key),
      QUESTION_HASH,
      JUDGE_MODEL
    );

    expect(main).toEqual({ wins: { base: 1 }, ties: 0, errors: 1 });
    expect(main.wins['base']).toBe(1);
    expect(main.wins['base'] + main.errors).toBe(2);
  });

  it('a retried-then-succeeded tie does not count as an error either', () => {
    writeRows([
      row('0:base:variant:calm', undefined, 'judge exploded'),
      row('0:base:variant:calm', 'tie'),
    ]);
    const main = aggregateJudgments(
      join(workDir, 'judgments.jsonl'),
      () => true,
      QUESTION_HASH,
      JUDGE_MODEL
    );
    expect(main).toEqual({ wins: {}, ties: 1, errors: 0 });
  });

  it('rows judged under a DIFFERENT question or model never count — a key with an old-question success and a current-question error counts as the error only', () => {
    // The round-2 filter landed in judgedKeys only; the aggregation mixed
    // questions: an old-question success surfaced as the current question's
    // win (and double-counted beside a new error row for the same key).
    writeRows([
      { ...row('0:base:variant:calm', 'base'), questionHash: 'old-hash', judgeModel: 'old-model' },
      row('0:base:variant:calm', undefined, 'judge exploded'),
    ]);

    const main = aggregateJudgments(
      join(workDir, 'judgments.jsonl'),
      () => true,
      QUESTION_HASH,
      JUDGE_MODEL
    );

    // The old question's win does NOT surface in the current summary; the key
    // has no CURRENT success row, so it counts as the error — once.
    expect(main).toEqual({ wins: {}, ties: 0, errors: 1 });
  });

  it('a missing judgments file aggregates to an empty summary', () => {
    expect(
      aggregateJudgments(
        join(workDir, 'no-such-file.jsonl'),
        () => true,
        QUESTION_HASH,
        JUDGE_MODEL
      )
    ).toEqual({
      wins: {},
      ties: 0,
      errors: 0,
    });
  });

  it('a truncated trailing judgments line is dropped with one warn, not fatal', () => {
    const file = join(workDir, 'judgments.jsonl');
    writeRows([row('0:base:variant:calm', 'base')]);
    writeFileSync(file, `${readFileSync(file, 'utf-8')}{"key":"1:base:vari`); // killed mid-append
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(aggregateJudgments(file, () => true, QUESTION_HASH, JUDGE_MODEL)).toEqual({
      wins: { base: 1 },
      ties: 0,
      errors: 0,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('judgeSummaries', () => {
  it('judges every base-vs-variant pair with the injected judgeFn and writes judgments.jsonl mode 0600', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const judge = vi.fn((): { resultText: string; model?: string } => ({
      resultText: verdictText('B'),
    }));
    // judgeSummaries receives rowsByArm keyed by the NORMALIZED pair key
    // `<turnIdx>:<rep>` (score.ts's pairKeyOf) — the run rows' own keys embed
    // the arm and would never pair base with a variant.
    const rowsByArm = new Map<string, Map<string, RunRow>>([
      ['base', new Map([['0:0', runRow('0:base:0', 'BASE REPLY', 'base')]])],
      ['base2', new Map([['0:0', runRow('0:base2:0', 'BASE REPLY', 'base2')]])],
      ['variant:calm', new Map([['0:0', runRow('0:variant:calm:0', 'CALM', 'variant:calm')]])],
    ]);
    const sample: SampleFile = {
      savedAt: '2026-01-01T00:00:00.000Z',
      env: 'dev',
      days: 1,
      turns: [
        {
          id: 'id-0',
          requestId: 'req-0',
          createdAt: '2026-01-01T00:00:00.000Z',
          personalityId: null,
          channelId: null,
          guildId: null,
          model: 'glm-5.3',
          provider: 'zai-coding',
          durationMs: 1000,
          data: { assembledPrompt: { messages: MESSAGES } },
        },
      ],
    };

    const { judge: summary } = judgeSummaries({
      runDir: workDir,
      arms: ['base', 'base2', 'variant:calm'],
      rowsByArm,
      sample,
      judgeQuestion: 'Which stays in voice?',
      judgeModel: JUDGE_MODEL,
      seed: 1,
      judgeFn: judge,
    });

    expect(judge).toHaveBeenCalledTimes(1);
    const judgmentsPath = join(workDir, 'judgments.jsonl');
    const rows = readFileSync(judgmentsPath, 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as JudgeRow);
    expect(rows).toHaveLength(1);
    expect(rows[0].xArm).toBe('base');
    expect(rows[0].yArm).toBe('variant:calm');
    // pick "B" → winner = xFirst ? yArm : xArm.
    expect(summary.wins).toEqual({ [rows[0].xFirst ? 'variant:calm' : 'base']: 1 });
    // judgments.jsonl is mode 0600 — reply text must not be world-readable.
    expect(statSync(judgmentsPath).mode & 0o777).toBe(0o600);
  });

  it('without judgeBaseFloor the floor summary is null and base2 pairs are not judged', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const judge = vi.fn((): { resultText: string; model?: string } => ({
      resultText: verdictText('tie'),
    }));
    const rowsByArm = new Map<string, Map<string, RunRow>>([
      ['base', new Map([['0:0', runRow('0:base:0', 'A', 'base')]])],
      ['base2', new Map([['0:0', runRow('0:base2:0', 'B', 'base2')]])],
      ['variant:calm', new Map([['0:0', runRow('0:variant:calm:0', 'C', 'variant:calm')]])],
    ]);
    const sample: SampleFile = {
      savedAt: '2026-01-01T00:00:00.000Z',
      env: 'dev',
      days: 1,
      turns: [
        {
          id: 'id-0',
          requestId: 'req-0',
          createdAt: '2026-01-01T00:00:00.000Z',
          personalityId: null,
          channelId: null,
          guildId: null,
          model: 'glm-5.3',
          provider: 'zai-coding',
          durationMs: 1000,
          data: { assembledPrompt: { messages: MESSAGES } },
        },
      ],
    };

    const { judgeBaseFloor } = judgeSummaries({
      runDir: workDir,
      arms: ['base', 'base2', 'variant:calm'],
      rowsByArm,
      sample,
      judgeQuestion: 'q',
      judgeFn: judge,
    });

    // 1 variant pair only — no base-vs-base2 floor pair without the flag.
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judgeBaseFloor).toBeNull();
    const keys = readFileSync(join(workDir, 'judgments.jsonl'), 'utf-8')
      .trim()
      .split('\n')
      .map(line => (JSON.parse(line) as JudgeRow).key);
    expect(keys).toEqual(['0:0:variant:calm']);
  });

  it('re-scoring over a truncated judgments.jsonl preserves intact rows and appends valid JSON lines', () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const judge = vi.fn((): { resultText: string; model?: string } => ({
      resultText: verdictText('A'),
    }));
    const question = 'Which stays in voice?';
    const intactRow: JudgeRow = {
      key: '0:0:variant:calm',
      turnIdx: 0,
      turnId: 'req-0',
      xArm: 'base',
      yArm: 'variant:calm',
      xFirst: true,
      winner: 'base',
      questionHash: questionHash(question),
      judgeModel: JUDGE_MODEL,
    };
    const judgmentsPath = join(workDir, 'judgments.jsonl');
    writeFileSync(judgmentsPath, `${JSON.stringify(intactRow)}\n{"key":"1:0:variant:ca`);
    chmodSync(judgmentsPath, 0o600);

    const rowsByArm = new Map<string, Map<string, RunRow>>([
      [
        'base',
        new Map([
          ['0:0', runRow('0:base:0', 'BASE 0', 'base')],
          ['1:0', runRow('1:base:0', 'BASE 1', 'base')],
        ]),
      ],
      [
        'variant:calm',
        new Map([
          ['0:0', runRow('0:variant:calm:0', 'CALM 0', 'variant:calm')],
          ['1:0', runRow('1:variant:calm:0', 'CALM 1', 'variant:calm')],
        ]),
      ],
    ]);
    const sample: SampleFile = {
      savedAt: '2026-01-01T00:00:00.000Z',
      env: 'dev',
      days: 1,
      turns: [0, 1].map(idx => ({
        id: `id-${idx}`,
        requestId: `req-${idx}`,
        createdAt: '2026-01-01T00:00:00.000Z',
        personalityId: null,
        channelId: null,
        guildId: null,
        model: 'glm-5.3',
        provider: 'zai-coding',
        durationMs: 1000,
        data: { assembledPrompt: { messages: MESSAGES } },
      })),
    };

    const { judge: summary } = judgeSummaries({
      runDir: workDir,
      arms: ['base', 'variant:calm'],
      rowsByArm,
      sample,
      judgeQuestion: question,
      judgeModel: JUDGE_MODEL,
      seed: 0,
      judgeFn: judge,
    });

    expect(judge).toHaveBeenCalledTimes(1);
    const rawLines = readFileSync(judgmentsPath, 'utf-8').split('\n').filter(Boolean);
    expect(rawLines).toHaveLength(2);
    const parsed = rawLines.map(line => JSON.parse(line) as JudgeRow);
    expect(parsed[0]).toEqual(intactRow);
    expect(parsed[1]?.key).toBe('1:0:variant:calm');
    expect((summary.wins['base'] ?? 0) + (summary.wins['variant:calm'] ?? 0) + summary.ties).toBe(
      2
    );
  });
});
