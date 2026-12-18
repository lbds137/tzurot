/**
 * Blind order-swapped judge for `prompt:replay score`.
 *
 * Per base-vs-variant pair, A/B order is randomized per pair (seeded PRNG,
 * order stored in the row), and a headless `claude` subprocess (the Anthropic
 * side of the owner's CLI — never OpenRouter, never the z.ai plan) picks a
 * winner against the `--judge-question` criterion. Verdicts parse by
 * brace-slice; one retry; both-fail records an error row. Reply text and
 * message content stay in the run dir (gitignored, mode 0600) and out of the
 * console.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

import { readJsonlRows, repairJsonlTail } from './jsonl.js';
import type { JudgeRow, ReplayMessage, RunRow, SampleFile } from './types.js';

const JUDGE_TIMEOUT_MS = 300_000;
const CONVERSATION_TAIL_CHARS = 4000;

export interface JudgeFnDeps {
  input: string;
  system: string;
  model: string;
}

/** Subprocess seam — tests inject a fake; production runs `claude -p`. */
export type JudgeFn = (deps: JudgeFnDeps) => { resultText: string; model?: string };

export interface JudgeSummary {
  wins: Record<string, number>;
  ties: number;
  errors: number;
}

export const JUDGE_OUTPUT_CONTRACT =
  'Answer with one JSON object and nothing else: ' +
  '{"a": <1-5>, "b": <1-5>, "pick": "A" | "B" | "tie", "why": "<one sentence>"}.';

export function judgeSystemPrompt(question: string): string {
  return (
    'You judge roleplay replies pairwise. You read a character card, the end of ' +
    'a conversation, and two candidate replies (A and B) written as that character ' +
    `to the same last message. Judge ONLY this question: ${question} ` +
    'Ignore everything else. ' +
    JUDGE_OUTPUT_CONTRACT
  );
}

export function buildJudgePrompt(
  messages: ReplayMessage[],
  replyA: string,
  replyB: string
): string {
  const sys = messages.find(m => m.role === 'system')?.content ?? '';
  const cardRe = /<character[\s\S]*?<\/character>/;
  const card = cardRe.exec(sys)?.[0] ?? sys.slice(0, CONVERSATION_TAIL_CHARS);
  const conversationEnd = (messages.at(-1)?.content ?? '').slice(-CONVERSATION_TAIL_CHARS);
  return (
    `<card>\n${card}\n</card>\n\n<conversation_end>\n<last_message>\n${conversationEnd}\n</last_message>\n</conversation_end>\n\n` +
    `<reply_A>\n${replyA}\n</reply_A>\n\n<reply_B>\n${replyB}\n</reply_B>`
  );
}

export function parseVerdict(resultText: string): {
  a: number;
  b: number;
  pick: string;
  why: string;
} {
  const json = resultText.slice(resultText.indexOf('{'), resultText.lastIndexOf('}') + 1);
  const parsed = JSON.parse(json) as { a?: unknown; b?: unknown; pick?: unknown; why?: unknown };
  const a = Number(parsed.a);
  const b = Number(parsed.b);
  const pick = String(parsed.pick);
  if (
    ![1, 2, 3, 4, 5].includes(a) ||
    ![1, 2, 3, 4, 5].includes(b) ||
    !['A', 'B', 'tie'].includes(pick)
  ) {
    throw new Error('bad verdict shape');
  }
  return { a, b, pick, why: typeof parsed.why === 'string' ? parsed.why : '' };
}

/** Production judge: a headless `claude` subprocess (Anthropic side of the
 * owner's CLI), prompt on stdin, result JSON parsed from --output-format json
 * (this claude version prints a stream-event array; older ones print the
 * result object alone). The child env strips EVERY `ANTHROPIC_*` variable
 * (TASK-1786): a logged-in parent session's Anthropic env must not steer the
 * headless judge's auth or model routing. */
export const execJudgeFn: JudgeFn = deps => {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('ANTHROPIC_')) childEnv[key] = value;
  }
  const out = execFileSync(
    'claude',
    [
      '-p',
      '--model',
      deps.model,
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
      deps.system,
    ],
    {
      input: deps.input,
      encoding: 'utf-8',
      cwd: '/tmp',
      env: childEnv,
      timeout: JUDGE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  return { resultText: extractResultText(out) };
};

function extractResultText(out: string): string {
  const parsed = JSON.parse(out) as unknown;
  const envelope = Array.isArray(parsed)
    ? ((parsed.find(e => (e as { type?: string }).type === 'result') ?? {}) as { result?: unknown })
    : (parsed as { result?: unknown });
  const result = envelope.result;
  return typeof result === 'string' ? result : '';
}

function judgePair(
  judgeFn: JudgeFn,
  system: string,
  model: string,
  prompt: string
): { a: number; b: number; pick: string; why: string } | { error: string } {
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { resultText } = judgeFn({ input: prompt, system, model });
      return parseVerdict(resultText);
    } catch (error) {
      lastError = (error instanceof Error ? error.message : String(error)).slice(0, 120);
    }
  }
  return { error: lastError };
}

interface JudgePairSpec {
  key: string;
  turnIdx: number;
  turnId: string;
  xArm: string;
  yArm: string;
  replyX: string;
  replyY: string;
  messages: ReplayMessage[];
}

interface JudgeContext {
  system: string;
  model: string;
  /** Hash of the judge question — part of the resume key filter (with the
   * model): a row judged under a different question/model must re-judge. */
  questionHash: string;
  outFile: string;
  rand: () => number;
  judgeFn: JudgeFn;
}

/** Judge a set of pairs into `outFile` (JSONL, mode 0600), resumable by key:
 * keys with a non-error row already judged under the SAME question hash AND
 * judge model are skipped — a changed `--judge-question` or `--judge-model`
 * re-judges every key rather than reprinting the old verdicts. */
export function runJudgeSet(specs: JudgePairSpec[], ctx: JudgeContext): number {
  const have = judgedKeys(ctx.outFile, ctx.questionHash, ctx.model);
  let appended = 0;
  for (const spec of specs) {
    if (have.has(spec.key)) continue;
    appendJudgeRow(spec, ctx);
    appended += 1;
  }
  return appended;
}

function judgedKeys(outFile: string, hash: string, model: string): Set<string> {
  const rows = readJsonlRows<JudgeRow>(outFile).filter(
    row => row.error === undefined && row.questionHash === hash && row.judgeModel === model
  );
  return new Set(rows.map(row => row.key));
}

function appendJudgeRow(spec: JudgePairSpec, ctx: JudgeContext): void {
  const xFirst = ctx.rand() < 0.5;
  const a = xFirst ? spec.replyX : spec.replyY;
  const b = xFirst ? spec.replyY : spec.replyX;
  const outcome = judgePair(
    ctx.judgeFn,
    ctx.system,
    ctx.model,
    buildJudgePrompt(spec.messages, a, b)
  );
  const row: JudgeRow = {
    key: spec.key,
    turnIdx: spec.turnIdx,
    turnId: spec.turnId,
    xArm: spec.xArm,
    yArm: spec.yArm,
    xFirst,
    questionHash: ctx.questionHash,
    judgeModel: ctx.model,
  };
  if ('error' in outcome) {
    row.error = outcome.error;
  } else {
    row.scoreX = xFirst ? outcome.a : outcome.b;
    row.scoreY = xFirst ? outcome.b : outcome.a;
    row.winner =
      outcome.pick === 'tie' ? 'tie' : (outcome.pick === 'A') === xFirst ? spec.xArm : spec.yArm;
    row.why = outcome.why;
  }
  // Same tail-repair contract as the runner's arm rows (see jsonl.ts): a
  // judgments file killed mid-append must not glue the fragment onto the
  // next verdict row.
  repairJsonlTail(ctx.outFile);
  appendFileSync(ctx.outFile, `${JSON.stringify(row)}\n`);
  chmodSync(ctx.outFile, 0o600);
  console.log(
    `judge ${spec.xArm} vs ${spec.yArm} turn#${spec.turnIdx}: ${row.error ?? `winner=${row.winner}`}`
  );
}

/** Wins/ties/errors aggregated over the WHOLE judgments file (so a resumed
 * score reports the complete set, not just this invocation's rows). The
 * caller decides which rows count via `matchesKey` — the main summary
 * EXCLUDES the base-floor rows (keys ending `:base-floor`) and the floor
 * summary keeps only them, so a re-score never mixes the two. Only rows
 * judged under the SAME question hash and judge model count (`hash`/`model` —
 * the same filter `judgedKeys` applies): rows from an earlier question are
 * another question's verdicts, and counting a key's last success across
 * questions would print the wrong question's verdicts (or double-count an
 * old win beside a new error) into the current summary. */
export function aggregateJudgments(
  outFile: string,
  matchesKey: (key: string) => boolean,
  hash: string,
  model: string
): JudgeSummary {
  const rows: JudgeRow[] = readJsonlRows<JudgeRow>(outFile).filter(
    row => matchesKey(row.key) && row.questionHash === hash && row.judgeModel === model
  );
  return summarizeRows(rows);
}

/** A base-floor judgment row's key suffix (`<pairKey>:base-floor`). */
export const BASE_FLOOR_SUFFIX = ':base-floor';

export function isBaseFloorKey(key: string): boolean {
  return key.endsWith(BASE_FLOOR_SUFFIX);
}

function summarizeRows(rows: JudgeRow[]): JudgeSummary {
  // A retried-then-succeeded key yields BOTH an old error row and a new
  // success row — counting both double-books the pair. Dedupe by key: the
  // LAST non-error row wins, and an error row counts only when the key has
  // no success row at all.
  const successByKey = new Map<string, JudgeRow>();
  const errorKeys = new Set<string>();
  for (const row of rows) {
    if (row.error !== undefined) {
      errorKeys.add(row.key);
    } else {
      successByKey.set(row.key, row);
      errorKeys.delete(row.key);
    }
  }
  const wins: Record<string, number> = {};
  let ties = 0;
  for (const row of successByKey.values()) {
    if (row.winner === 'tie') {
      ties += 1;
    } else if (row.winner !== undefined) {
      wins[row.winner] = (wins[row.winner] ?? 0) + 1;
    }
  }
  return { wins, ties, errors: errorKeys.size };
}

/** Hash of the judge question recorded on every judgment row — a re-score
 * with a different `--judge-question` must re-judge, never reprint the old
 * question's verdicts as the new one's. Hex, first 16 chars. */
export function questionHash(question: string): string {
  return createHash('sha256').update(question, 'utf-8').digest('hex').slice(0, 16);
}

/** Deterministic PRNG (mulberry32) so a given seed reproduces the A/B order. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface JudgeRunDeps {
  runDir: string;
  arms: string[];
  rowsByArm: Map<string, Map<string, RunRow>>;
  sample: SampleFile;
  judgeQuestion: string;
  judgeModel?: string;
  judgeBaseFloor?: boolean;
  seed?: number;
  judgeFn?: JudgeFn;
}

interface RunDirFiles {
  runDir: string;
  arms: string[];
  rowsByArm: Map<string, Map<string, RunRow>>;
  sample: SampleFile;
}

function buildVariantSpecs(deps: RunDirFiles, arm: string): JudgePairSpec[] {
  const baseRows = deps.rowsByArm.get('base') ?? new Map<string, RunRow>();
  const specs: JudgePairSpec[] = [];
  for (const [pairKey, variantRow] of deps.rowsByArm.get(arm) ?? new Map<string, RunRow>()) {
    const baseRow = baseRows.get(pairKey);
    const turnIdx = Number(pairKey.split(':')[0]);
    const messages = deps.sample.turns[turnIdx]?.data.assembledPrompt?.messages;
    if (baseRow === undefined || messages === undefined) continue;
    specs.push({
      key: `${pairKey}:${arm}`,
      turnIdx,
      turnId: variantRow.turnId,
      xArm: 'base',
      yArm: arm,
      replyX: baseRow.content ?? '',
      replyY: variantRow.content ?? '',
      messages,
    });
  }
  return specs;
}

function buildFloorSpecs(deps: RunDirFiles): JudgePairSpec[] {
  const baseRows = deps.rowsByArm.get('base') ?? new Map<string, RunRow>();
  const base2Rows = deps.rowsByArm.get('base2') ?? new Map<string, RunRow>();
  const specs: JudgePairSpec[] = [];
  for (const [pairKey, row] of baseRows) {
    const other = base2Rows.get(pairKey);
    const turnIdx = Number(pairKey.split(':')[0]);
    const messages = deps.sample.turns[turnIdx]?.data.assembledPrompt?.messages;
    if (other === undefined || messages === undefined) continue;
    specs.push({
      key: `${pairKey}${BASE_FLOOR_SUFFIX}`,
      turnIdx,
      turnId: row.turnId,
      xArm: 'base',
      yArm: 'base2',
      replyX: row.content ?? '',
      replyY: other.content ?? '',
      messages,
    });
  }
  return specs;
}

/** Judge every base-vs-variant pair, and (opt-in) base-vs-base as the judge's
 * own disagreement floor. Summaries aggregate the whole judgments file. */
export function judgeSummaries(deps: JudgeRunDeps): {
  judge: JudgeSummary;
  judgeBaseFloor: JudgeSummary | null;
} {
  const ctx: JudgeContext = {
    system: judgeSystemPrompt(deps.judgeQuestion),
    model: deps.judgeModel ?? 'opus',
    questionHash: questionHash(deps.judgeQuestion),
    outFile: join(deps.runDir, 'judgments.jsonl'),
    rand: mulberry32(deps.seed ?? 0),
    judgeFn: deps.judgeFn ?? execJudgeFn,
  };
  const runDeps: RunDirFiles = {
    runDir: deps.runDir,
    arms: deps.arms,
    rowsByArm: deps.rowsByArm,
    sample: deps.sample,
  };
  for (const arm of runDeps.arms.filter(a => a.startsWith('variant:'))) {
    runJudgeSet(buildVariantSpecs(runDeps, arm), ctx);
  }
  const judge = aggregateJudgments(
    ctx.outFile,
    key => !isBaseFloorKey(key),
    ctx.questionHash,
    ctx.model
  );
  let judgeBaseFloor: JudgeSummary | null = null;
  if (deps.judgeBaseFloor === true) {
    runJudgeSet(buildFloorSpecs(runDeps), ctx);
    judgeBaseFloor = aggregateJudgments(ctx.outFile, isBaseFloorKey, ctx.questionHash, ctx.model);
  }
  return { judge, judgeBaseFloor };
}
