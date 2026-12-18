import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  compilePatterns,
  computeNoiseFloor,
  countMatches,
  patternCounts,
  scoreRun,
} from './score.js';
import { turnSliceHash } from './manifest.js';
import {
  buildJudgePrompt,
  judgeSystemPrompt,
  mulberry32,
  parseVerdict,
  questionHash,
} from './judge.js';
import type { JudgeFn } from './judge.js';
import type { RunRow, SampleFile, SavedTurn } from './types.js';

let workDir: string;

function row(key: string, content: string, ok = true): RunRow {
  return {
    key,
    turnIdx: Number(key.split(':')[0]),
    turnId: `req-${key.split(':')[0]}`,
    arm: 'x',
    rep: 0,
    ok,
    content,
  };
}

function writeArm(arm: string, rows: RunRow[]): void {
  const dir = join(workDir, 'reports', 'prompt-replay', 'run-t1');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${arm.replace(/[:]/g, '__')}.jsonl`);
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  chmodSync(file, 0o600);
}

function makeTurn(turnIdx: number): SavedTurn {
  return {
    id: `id-${turnIdx}`,
    requestId: `req-${turnIdx}`,
    createdAt: new Date().toISOString(),
    personalityId: null,
    channelId: null,
    guildId: null,
    model: 'glm-5.3',
    provider: 'zai-coding',
    durationMs: 1000,
    data: {
      assembledPrompt: {
        messages: [
          {
            role: 'system',
            content: 'PREAMBLE <character name="Lilith">CARD TEXT: the OLD VOICE</character> TAIL',
          },
          { role: 'user', content: 'the trigger turn' },
        ],
      },
      meta: { requestId: `req-${turnIdx}` },
    },
  };
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-score-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workDir, { recursive: true, force: true });
});

describe('pattern counts', () => {
  it('counts per arm × pattern and per turn × arm × pattern, case-insensitively', () => {
    const rows = new Map<string, Map<string, RunRow>>([
      ['base', new Map([['0:base:0', row('0:base:0', 'sorry sorry SORRY fine')]])],
      ['base2', new Map([['0:base2:0', row('0:base2:0', 'sorry')]])],
    ]);
    const compiled = compilePatterns([{ name: 'apology', regex: 'sorry' }]);
    const counts = patternCounts(rows, compiled);
    expect(counts.perArm).toEqual({ base: { apology: 3 }, base2: { apology: 1 } });
    expect(counts.perTurn['0:base:0']?.base?.apology).toBe(3);
    expect(counts.perTurn['0:base2:0']?.base2?.apology).toBe(1);
  });

  it('rejects an invalid regex loudly', () => {
    expect(() => compilePatterns([{ name: 'bad', regex: '[' }])).toThrow(/not a valid regex/);
  });

  it('countMatches handles the i flag from the compiler, not the pattern text', () => {
    const compiled = compilePatterns([{ name: 'p', regex: 'SORRY' }]);
    expect(countMatches(compiled[0].re, 'a sorry b')).toBe(1);
  });
});

describe('noise floor', () => {
  it('two identical base arms yield an all-zero floor', () => {
    const rowsA = new Map([['0:base:0', row('0:base:0', 'same text sorry')]]);
    const rowsB = new Map([['0:base:0', row('0:base2:0', 'same text sorry')]]);
    const floor = computeNoiseFloor(
      rowsA,
      rowsB,
      compilePatterns([{ name: 'apology', regex: 'sorry' }])
    );
    expect(floor.pairs).toBe(1);
    expect(floor.lengthDiff).toEqual({ mean: 0, max: 0 });
    expect(floor.patternDiff.apology).toEqual({ mean: 0, max: 0 });
  });

  it('a divergent pair shows its diffs', () => {
    const rowsA = new Map([['0:base:0', row('0:base:0', 'aaaa')]]);
    const rowsB = new Map([['0:base:0', row('0:base2:0', 'aa')]]);
    const floor = computeNoiseFloor(rowsA, rowsB, []);
    expect(floor.pairs).toBe(1);
    expect(floor.lengthDiff.max).toBe(2);
  });
});

describe('seeded blind order', () => {
  it('mulberry32 is deterministic per seed and differs across seeds', () => {
    const a1 = mulberry32(0);
    const a2 = mulberry32(0);
    const seqA = [a1(), a1(), a1()];
    expect(seqA).toEqual([a2(), a2(), a2()]);
    const b = mulberry32(1);
    expect([b(), b(), b()]).not.toEqual(seqA);
  });
});

describe('judge prompt + verdict parsing', () => {
  it('builds card + conversation end + reply_A/reply_B', () => {
    const messages = makeTurn(0).data.assembledPrompt?.messages ?? [];
    const prompt = buildJudgePrompt(messages, 'REPLY A TEXT', 'REPLY B TEXT');
    expect(prompt).toContain('<character name="Lilith">CARD TEXT: the OLD VOICE</character>');
    expect(prompt).toContain('<reply_A>\nREPLY A TEXT\n</reply_A>');
    expect(prompt).toContain('<reply_B>\nREPLY B TEXT\n</reply_B>');
    expect(prompt).toContain('the trigger turn');
    expect(prompt).not.toContain('judge');
  });

  it('falls back to a truncated system message when no card block exists', () => {
    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
      { role: 'system', content: 'NO CARD BLOCK HERE' },
      { role: 'user', content: 'hi' },
    ];
    const prompt = buildJudgePrompt(messages, 'A', 'B');
    expect(prompt).toContain('NO CARD BLOCK HERE');
  });

  it('parses a verdict by brace-slice out of surrounding prose', () => {
    const verdict = parseVerdict('noise {"a": 4, "b": 2, "pick": "A", "why": "closer."} trailing');
    expect(verdict).toEqual({ a: 4, b: 2, pick: 'A', why: 'closer.' });
  });

  it('rejects a malformed verdict shape', () => {
    expect(() => parseVerdict('{"a": 9, "b": 2, "pick": "A"}')).toThrow(/bad verdict shape/);
    expect(() => parseVerdict('no json at all')).toThrow();
  });

  it('the system prompt embeds the judge question and the JSON contract', () => {
    const system = judgeSystemPrompt('Which reply is more agreeable?');
    expect(system).toContain('Which reply is more agreeable?');
    expect(system).toContain('"pick"');
  });
});

describe('scoreRun', () => {
  function primeRunDir(): void {
    writeArm('base', [
      row('0:base:0', 'BASE REPLY sorry'),
      row('1:base:0', 'BASE TWO sorry sorry'),
    ]);
    writeArm('base2', [
      row('0:base2:0', 'BASE REPLY sorry'),
      row('1:base2:0', 'BASE TWO sorry sorry'),
    ]);
    writeArm('variant:calm', [
      row('0:variant:calm:0', 'CALM REPLY'),
      row('1:variant:calm:0', 'CALM TWO'),
    ]);
    writeFileSync(
      join(workDir, 'sample.json'),
      JSON.stringify({ turns: [makeTurn(0), makeTurn(1)] })
    );
    writeFileSync(
      join(workDir, 'patterns.json'),
      JSON.stringify([{ name: 'apology', regex: 'sorry' }])
    );
  }

  const samplePath = (): string => join(workDir, 'sample.json');
  const patternsPath = (): string => join(workDir, 'patterns.json');

  const VERDICT = (pick: string): string => JSON.stringify({ a: 4, b: 3, pick, why: 'w' });

  function fixedJudge(picks: string[]): JudgeFn {
    let i = 0;
    return vi.fn(() => ({ resultText: VERDICT(picks[i++ % picks.length]) }));
  }

  it('a truncated trailing arm row is dropped with one warn; the intact rows still score', async () => {
    primeRunDir();
    const baseFile = join(workDir, 'reports', 'prompt-replay', 'run-t1', 'base.jsonl');
    writeFileSync(
      baseFile,
      `${JSON.stringify(row('0:base:0', 'BASE REPLY sorry'))}\n{"key":"1:base:0"`
    );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const summary = await scoreRun({
      label: 't1',
      patternsPath: patternsPath(),
      outRoot: workDir,
    });
    // Only the intact base row scored; the truncated one was dropped, not fatal.
    expect(summary.patterns?.perArm['base']?.apology).toBe(1);
    expect(summary.floor?.pairs).toBe(1);
  });

  it('writes patterns + floor + judge summary; verdict rows honor the blind order', async () => {
    primeRunDir();
    const judge = fixedJudge(['B']);
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => void printed.push(args.map(a => String(a)).join(' '))
    );
    const summary = await scoreRun({
      label: 't1',
      patternsPath: patternsPath(),
      judgeQuestion: 'Which stays in voice?',
      outRoot: workDir,
      judgeFn: judge,
      samplePath: samplePath(),
    });
    expect(summary.patterns?.perArm).toEqual({
      base: { apology: 3 },
      base2: { apology: 3 },
      'variant:calm': { apology: 0 },
    });
    expect(summary.floor?.pairs).toBe(2);
    const judgments = readFileSync(
      join(workDir, 'reports', 'prompt-replay', 'run-t1', 'judgments.jsonl'),
      'utf-8'
    )
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(judgments).toHaveLength(2);
    // Pick "B" → winner = xFirst ? yArm : xArm. The row's stored order must
    // determine the arm the win lands on — that IS the blind-order contract.
    const expectedWins: Record<string, number> = {};
    for (const r of judgments) {
      expect(r.xArm).toBe('base');
      expect(r.yArm).toBe('variant:calm');
      expect(typeof r.xFirst).toBe('boolean');
      const expectedWinner = r.xFirst ? 'variant:calm' : 'base';
      expect(r.winner).toBe(expectedWinner);
      expectedWins[expectedWinner] = (expectedWins[expectedWinner] ?? 0) + 1;
    }
    expect(summary.judge?.wins).toEqual(expectedWins);
    // Console carries counts/verdicts only — never reply text.
    const printedText = printed.join('\n');
    expect(printedText).not.toContain('BASE REPLY');
    expect(printedText).not.toContain('CALM REPLY');
    expect(printedText).toContain('noise floor');
    // The comparison against base prints PER PAIR over shared keys with the
    // floor's {mean, max} shape — signed and absolute — not a signed total
    // (base rows 16/20 chars, 1/2 apologies; variant rows 10/8 chars, 0
    // apologies → len diffs −6/−12, apology diffs −1/−2).
    expect(summary.variantDiffs?.['variant:calm']).toEqual({
      pairs: 2,
      lengthDiff: { mean: -9, maxSigned: -6, meanAbs: 9, maxAbs: 12 },
      patternDiff: { apology: { mean: -1.5, maxSigned: -1, meanAbs: 1.5, maxAbs: 2 } },
    });
    expect(printedText).toContain('variant vs base per-pair diff');
    expect(printedText).toContain(
      'variant:calm vs base: pairs=2 lenDiff signed mean=-9.0 maxSigned=-6 abs mean=9.0 max=12'
    );
    expect(printedText).toContain(
      'pattern "apology": signed mean=-1.50 maxSigned=-1 abs mean=1.50 max=2'
    );
  });

  it('judge order swap actually swaps which arm wins (blind-order integrity)', async () => {
    primeRunDir();
    // Seed 1 orders pair 1 with xFirst=false and pair 2 with xFirst=true
    // (probed: mulberry32(1) → 0.627, 0.0027), so the same verdict text lands
    // on both arms — the swap is real, not cosmetic.
    const judge = fixedJudge(['B', 'B']);
    await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: judge,
      samplePath: samplePath(),
      outRoot: workDir,
      seed: 1,
    });
    const judgments = readFileSync(
      join(workDir, 'reports', 'prompt-replay', 'run-t1', 'judgments.jsonl'),
      'utf-8'
    )
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    // Same verdict text every time, but the winner arm follows each row's own
    // stored A/B order: pick "B" → xFirst ? yArm : xArm.
    const winners = judgments.map(r => (r.xFirst ? 'variant:calm' : 'base'));
    expect(new Set(winners).size).toBe(2);
  });

  it('both-fail judge calls record an error row and do not count as wins', async () => {
    primeRunDir();
    const judge: JudgeFn = vi.fn(() => {
      throw new Error('cli exploded');
    });
    const summary = await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: judge,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    expect(summary.judge?.errors).toBe(2);
    expect(summary.judge?.wins).toEqual({});
    // One retry per pair: 2 pairs × 2 attempts.
    expect(judge).toHaveBeenCalledTimes(4);
    const rows = readFileSync(
      join(workDir, 'reports', 'prompt-replay', 'run-t1', 'judgments.jsonl'),
      'utf-8'
    )
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(rows.every(r => typeof r.error === 'string')).toBe(true);
  });

  it('judge resume skips keys already judged; score.json lands mode 0600', async () => {
    primeRunDir();
    const judge = fixedJudge(['A']);
    await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: judge,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    const judgmentsFile = join(workDir, 'reports', 'prompt-replay', 'run-t1', 'judgments.jsonl');
    const firstPass = readFileSync(judgmentsFile, 'utf-8').trim().split('\n').length;
    const judge2 = fixedJudge(['B']);
    const summary = await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: judge2,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    // Aggregation reads the WHOLE file, so a resumed score reports the full set.
    const rows = readFileSync(judgmentsFile, 'utf-8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    const expectedWins: Record<string, number> = {};
    for (const r of rows) {
      const winner = r.xFirst ? 'base' : 'variant:calm'; // pick "A" → xFirst ? xArm : yArm
      expectedWins[winner] = (expectedWins[winner] ?? 0) + 1;
    }
    expect(summary.judge?.wins).toEqual(expectedWins);
    expect(readFileSync(judgmentsFile, 'utf-8').trim().split('\n')).toHaveLength(firstPass);
    expect(
      statSync(join(workDir, 'reports', 'prompt-replay', 'run-t1', 'score.json')).mode & 0o777
    ).toBe(0o600);
  });

  it('--judge-base-floor judges base vs base2 into a separate summary', async () => {
    primeRunDir();
    const judge = fixedJudge(['tie']);
    const summary = await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: judge,
      samplePath: samplePath(),
      outRoot: workDir,
      judgeBaseFloor: true,
    });
    expect(summary.judgeBaseFloor?.ties).toBe(2);
    expect(summary.judge?.ties).toBe(2);
  });

  it('a re-score of a floor-judged run dir keeps floor rows out of the MAIN summary', async () => {
    primeRunDir();
    const judge = fixedJudge(['tie']);
    const withFloor = await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: judge,
      samplePath: samplePath(),
      outRoot: workDir,
      judgeBaseFloor: true,
    });
    // First pass: floor summary reports its own 2 rows; main summary the 2 variant rows.
    expect(withFloor.judgeBaseFloor?.ties).toBe(2);
    expect(withFloor.judge?.ties).toBe(2);
    const rows = readFileSync(
      join(workDir, 'reports', 'prompt-replay', 'run-t1', 'judgments.jsonl'),
      'utf-8'
    )
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(rows).toHaveLength(4); // 2 variant + 2 base-floor
    // Re-score (resume, no floor flag): the file still holds all 4 rows, but
    // the main summary must count ONLY the variant rows — the floor rows'
    // keys end ':base-floor' and are excluded.
    const resumed = await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: fixedJudge(['A']),
      samplePath: samplePath(),
      outRoot: workDir,
    });
    expect(resumed.judge?.ties).toBe(2);
    expect(resumed.judgeBaseFloor).toBeNull();
  });

  it('without --patterns or --judge-question nothing is scored and no judge call is made', async () => {
    primeRunDir();
    const judge = fixedJudge(['A']);
    const summary = await scoreRun({
      label: 't1',
      judgeFn: judge,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    expect(summary.patterns).toBeNull();
    expect(summary.floor).toBeNull();
    expect(summary.judge).toBeNull();
    expect(judge).not.toHaveBeenCalled();
    expect(existsSync(join(workDir, 'reports', 'prompt-replay', 'run-t1', 'score.json'))).toBe(
      true
    );
  });

  it('a re-score with a DIFFERENT --judge-question re-judges every key instead of reprinting old verdicts', async () => {
    primeRunDir();
    const firstJudge = fixedJudge(['A']);
    const first = await scoreRun({
      label: 't1',
      judgeQuestion: 'Which stays in voice?',
      judgeFn: firstJudge,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    const judgmentsFile = join(workDir, 'reports', 'prompt-replay', 'run-t1', 'judgments.jsonl');
    const afterFirst = readFileSync(judgmentsFile, 'utf-8').trim().split('\n').length;
    expect(afterFirst).toBe(2);

    const secondJudge = fixedJudge(['B']);
    const second = await scoreRun({
      label: 't1',
      judgeQuestion: 'Which is funnier?',
      judgeFn: secondJudge,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    // The changed question re-judged BOTH keys — zero new calls would mean
    // the old question's verdicts were being presented as the new one's.
    expect(secondJudge).toHaveBeenCalledTimes(2);
    const rows = readFileSync(judgmentsFile, 'utf-8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as { questionHash?: string; xFirst?: boolean });
    expect(rows).toHaveLength(4);
    expect(
      rows.slice(0, 2).every(r => r.questionHash === questionHash('Which stays in voice?'))
    ).toBe(true);
    expect(rows.slice(2).every(r => r.questionHash === questionHash('Which is funnier?'))).toBe(
      true
    );
    // The summaries follow the SAME question filter the resume cache applies:
    // each score reports ITS OWN question's verdicts, never the other
    // question's rows. Default seed 0 orders BOTH pairs xFirst=true (probed:
    // mulberry32(0) → 0.2664, 0.0003), so pick "A" lands every win on base
    // (xFirst ? xArm : yArm) and pick "B" every win on variant:calm.
    expect(first.judge?.wins).toEqual({ base: 2 });
    expect(second.judge?.wins).toEqual({ 'variant:calm': 2 });

    // A THIRD score, back to Q1: every key is already judged under Q1's hash —
    // zero re-judges — and the summary shows Q1's verdicts, never Q2's (the
    // aggregation must not pick the file's LAST success row per key whatever
    // its question).
    const thirdJudge = fixedJudge(['A']);
    const third = await scoreRun({
      label: 't1',
      judgeQuestion: 'Which stays in voice?',
      judgeFn: thirdJudge,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    expect(thirdJudge).toHaveBeenCalledTimes(0);
    expect(third.judge?.wins).toEqual({ base: 2 });
    expect(third.judge?.errors).toBe(0);
  });

  it('an old-question success beside a current-question error counts NEITHER double — the current summary reports the error only', async () => {
    primeRunDir();
    await scoreRun({
      label: 't1',
      judgeQuestion: 'Which stays in voice?',
      judgeFn: fixedJudge(['A']),
      samplePath: samplePath(),
      outRoot: workDir,
    });
    // Re-score under a new question with a judge that always fails: both keys
    // re-judge into error rows; the old question's wins must not surface.
    const failing: JudgeFn = vi.fn(() => {
      throw new Error('judge exploded');
    });
    const summary = await scoreRun({
      label: 't1',
      judgeQuestion: 'Which is funnier?',
      judgeFn: failing,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    expect(summary.judge?.errors).toBe(2);
    expect(summary.judge?.wins).toEqual({});
  });

  it('a changed --judge-model also re-judges every key', async () => {
    primeRunDir();
    await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeModel: 'opus',
      judgeFn: fixedJudge(['A']),
      samplePath: samplePath(),
      outRoot: workDir,
    });
    const secondJudge = fixedJudge(['B']);
    await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeModel: 'haiku',
      judgeFn: secondJudge,
      samplePath: samplePath(),
      outRoot: workDir,
    });
    expect(secondJudge).toHaveBeenCalledTimes(2);
  });

  it('score without --sample uses the run manifest’s recorded sample, not the lexically newest file', async () => {
    primeRunDir();
    // The run started on THIS sample — recorded in its manifest.
    writeFileSync(
      join(workDir, 'reports', 'prompt-replay', 'run-t1', 'manifest.json'),
      JSON.stringify({ label: 't1', samplePath: join(workDir, 'manifest-sample.json') })
    );
    writeFileSync(
      join(workDir, 'manifest-sample.json'),
      JSON.stringify({ turns: [makeTurn(0), makeTurn(1)] })
    );
    // A decoy that sorts lexically NEWEST — the old fallback would silently
    // pick it (it carries no turns, so judging it would make zero calls).
    writeFileSync(
      join(workDir, 'reports', 'prompt-replay', 'sample-9999-01-01.json'),
      JSON.stringify({ turns: [] })
    );
    const judge = fixedJudge(['A']);
    await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: judge,
      outRoot: workDir,
    });
    // Judged against the manifest sample's two turns, not the decoy's zero.
    expect(judge).toHaveBeenCalledTimes(2);
  });

  it('an explicit --sample that disagrees with the run manifest is refused loudly', async () => {
    primeRunDir();
    writeFileSync(
      join(workDir, 'reports', 'prompt-replay', 'run-t1', 'manifest.json'),
      JSON.stringify({ label: 't1', samplePath: samplePath() })
    );
    const judge = fixedJudge(['A']);
    await expect(
      scoreRun({
        label: 't1',
        judgeQuestion: 'q',
        judgeFn: judge,
        samplePath: join(workDir, 'other-sample.json'),
        outRoot: workDir,
      })
    ).rejects.toThrow(/--sample .* disagrees with the run manifest/);
    expect(judge).not.toHaveBeenCalled();
  });

  it('without a manifest the lexically newest sample-*.json is still the fallback', async () => {
    primeRunDir();
    const fallback = join(workDir, 'reports', 'prompt-replay', 'sample-2026-01-01.json');
    writeFileSync(fallback, JSON.stringify({ turns: [makeTurn(0), makeTurn(1)] }));
    const judge = fixedJudge(['A']);
    await scoreRun({
      label: 't1',
      judgeQuestion: 'q',
      judgeFn: judge,
      outRoot: workDir,
    });
    expect(judge).toHaveBeenCalledTimes(2);
  });

  describe('score-side sample content check (the manifest hash)', () => {
    /** A manifest that records the run's consumed slice, plus a sample file
     * holding EXACTLY those turn objects (makeTurn stamps a fresh createdAt
     * per call, so the same array reference is what pins the hash). */
    function primeManifestSample(): { turns: SavedTurn[] } {
      primeRunDir();
      const turns = [makeTurn(0), makeTurn(1)];
      writeFileSync(samplePath(), JSON.stringify({ turns }));
      writeFileSync(
        join(workDir, 'reports', 'prompt-replay', 'run-t1', 'manifest.json'),
        JSON.stringify({
          label: 't1',
          samplePath: samplePath(),
          sampleTurnsHash: turnSliceHash(turns),
          sampleTurnsCount: turns.length,
        })
      );
      return { turns };
    }

    it('a same-path sample whose content changed since the run started is refused before any judge call', async () => {
      primeManifestSample();
      // save's default output is sample-<local date>.json — a second same-day
      // save re-writes the file at the same path. The hash covers the turns
      // slice only, so the edit is made to the turn payload itself (fresh
      // makeTurn calls can land in the same millisecond and round-trip
      // byte-identical).
      const sample = JSON.parse(readFileSync(samplePath(), 'utf-8')) as SampleFile;
      const messages = sample.turns[0].data.assembledPrompt?.messages;
      if (messages !== undefined) {
        messages[0].content = 'A DIFFERENT CARD';
      }
      writeFileSync(samplePath(), JSON.stringify(sample));
      const judge = fixedJudge(['A']);
      await expect(
        scoreRun({
          label: 't1',
          judgeQuestion: 'q',
          judgeFn: judge,
          outRoot: workDir,
        })
      ).rejects.toThrow(/content changed/);
      expect(judge).not.toHaveBeenCalled();
    });

    it('a sample APPENDED after the run still scores when the consumed slice is unchanged', async () => {
      const { turns } = primeManifestSample();
      writeFileSync(samplePath(), JSON.stringify({ turns: [...turns, makeTurn(2)] }));
      const judge = fixedJudge(['A']);
      const summary = await scoreRun({
        label: 't1',
        judgeQuestion: 'q',
        judgeFn: judge,
        outRoot: workDir,
      });
      // The grow-the-sample workflow is legitimate — the consumed slice's
      // hash still matches, so judging proceeds (2 variant pairs).
      expect(judge).toHaveBeenCalledTimes(2);
      expect(summary.judge?.errors).toBe(0);
    });

    it('a manifest that recorded no hash skips the check — edited content cannot be verified, not refused', async () => {
      primeRunDir();
      writeFileSync(
        join(workDir, 'reports', 'prompt-replay', 'run-t1', 'manifest.json'),
        JSON.stringify({ label: 't1', samplePath: samplePath() })
      );
      // Pre-hash manifest: the content is un-verifiable — fail-open like
      // resume's check, never a spurious refusal.
      writeFileSync(samplePath(), JSON.stringify({ turns: [makeTurn(0), makeTurn(1)] }));
      const judge = fixedJudge(['A']);
      await scoreRun({
        label: 't1',
        judgeQuestion: 'q',
        judgeFn: judge,
        outRoot: workDir,
      });
      expect(judge).toHaveBeenCalledTimes(2);
    });
  });

  it('a missing run dir fails loudly', async () => {
    await expect(scoreRun({ label: 'nope' })).rejects.toThrow(/run dir not found/);
  });
});
