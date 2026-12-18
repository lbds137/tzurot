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

const mockQueryRaw = vi.fn();
const mockDisconnect = vi.fn();
vi.mock('../../memory/prisma-env.js', () => ({
  getPrismaForEnv: vi.fn(async () => ({
    prisma: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
    disconnect: mockDisconnect,
  })),
}));

import { localDateStamp, saveReplaySample, turnTokenEstimate } from './save.js';
import type { SavedTurn } from './types.js';

const OWNER_ID = '278863839632818186';

function makeRow(id: string, estimate: number): Record<string, unknown> {
  return {
    id,
    request_id: `req-${id}`,
    created_at: new Date(Date.now() - 3_600_000), // 1h old
    personality_id: null,
    channel_id: null,
    guild_id: null,
    model: 'glm-5.3',
    provider: 'zai-coding',
    duration_ms: 1000,
    data: {
      assembledPrompt: {
        messages: [{ role: 'system', content: 'SECRET CARD BODY' }],
        totalTokenEstimate: estimate,
      },
    },
  };
}

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-save-'));
  mkdirSync(join(workDir, 'reports'), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workDir, { recursive: true, force: true });
  mockQueryRaw.mockReset();
});

describe('saveReplaySample filter shape', () => {
  it('filters on userId, provider, error-null, and the look-back window (the prototype pull query)', async () => {
    mockQueryRaw.mockResolvedValueOnce([makeRow('a', 10)]);
    await saveReplaySample({ env: 'dev', ownerDiscordId: OWNER_ID, days: 7, outRoot: workDir });
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    // $queryRaw is a tagged template: [strings, ...params].
    const [strings, ownerParam, daysParam] = mockQueryRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const sql = strings.join('${}');
    expect(sql).toContain('llm_diagnostic_logs');
    // The replay target endpoint only — an OpenRouter-logged turn would
    // replay against the paid z.ai key and 400-loop.
    expect(sql).toContain("l.provider = 'zai-coding'");
    expect(sql).toContain("(l.data->'error') IS NULL");
    expect(sql).toContain('l.user_id =');
    expect(sql).toContain('make_interval');
    expect(sql).toContain('LIMIT');
    // --days is unbounded upward, so the window alone doesn't bound the query.
    expect(sql).toMatch(/LIMIT\s+\$\{\}/);
    const limitParam = mockQueryRaw.mock.calls[0][3];
    expect(limitParam).toBe(2000);
    expect(ownerParam).toBe(OWNER_ID);
    expect(daysParam).toBe(7);
    expect(mockDisconnect).toHaveBeenCalled();
  });

  it('selects ONLY the mined columns (no trigger/response message ids)', async () => {
    mockQueryRaw.mockResolvedValueOnce([]);
    await saveReplaySample({ env: 'dev', ownerDiscordId: OWNER_ID, days: 7, outRoot: workDir });
    const [strings] = mockQueryRaw.mock.calls[0] as [TemplateStringsArray];
    const sql = strings.join('${}');
    expect(sql).toContain('l.request_id');
    expect(sql).toContain('l.data');
    expect(sql).not.toContain('trigger_message_id');
    expect(sql).not.toContain('response_message_ids');
  });
});

describe('saveReplaySample output', () => {
  it('writes the sample mode 0600 under reports/ with a 0700 dir; summary carries no content', async () => {
    mockQueryRaw.mockResolvedValueOnce([makeRow('a', 100), makeRow('b', 40)]);
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => void printed.push(args.map(a => String(a)).join(' '))
    );
    const outPath = join('reports', 'prompt-replay', 'sample-test.json');
    await saveReplaySample({
      env: 'dev',
      ownerDiscordId: OWNER_ID,
      days: 7,
      outPath,
      outRoot: workDir,
    });
    const file = join(workDir, outPath);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(workDir, 'reports', 'prompt-replay')).mode & 0o777).toBe(0o700);
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { turns: { id: string }[] };
    expect(parsed.turns.map(t => t.id)).toEqual(['a', 'b']);
    const printedText = printed.join('\n');
    expect(printedText).toContain('Saved 2 turns');
    expect(printedText).toContain('1.0h old');
    expect(printedText).toContain('140'); // 100 + 40 token estimate
    expect(printedText).not.toContain(OWNER_ID);
    expect(printedText).not.toContain('SECRET CARD BODY'); // content never printed
  });

  it('rejects an output path outside reports/', async () => {
    await expect(
      saveReplaySample({
        env: 'dev',
        ownerDiscordId: OWNER_ID,
        days: 7,
        outPath: '../escape.json',
        outRoot: workDir,
      })
    ).rejects.toThrow(/under reports/);
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });

  it('falls back to a chars/4 estimate when the payload carries no logged estimate', () => {
    const turn = {
      id: 'x',
      requestId: 'r',
      createdAt: new Date().toISOString(),
      personalityId: null,
      channelId: null,
      guildId: null,
      model: 'm',
      provider: 'p',
      durationMs: 0,
      data: {
        assembledPrompt: { messages: [{ role: 'system' as const, content: 'abcd'.repeat(10) }] },
      },
    } as SavedTurn;
    expect(turnTokenEstimate(turn)).toBe(10); // 40 chars / 4
    const withEstimate = {
      ...turn,
      data: { assembledPrompt: { totalTokenEstimate: 99 } },
    } as SavedTurn;
    expect(turnTokenEstimate(withEstimate)).toBe(99);
  });
});

describe('localDateStamp', () => {
  it('formats a local-calendar YYYY-MM-DD', () => {
    expect(localDateStamp(new Date(2026, 11, 18, 23, 5))).toBe('2026-12-18');
  });
});

describe('chmod is applied even when the file pre-exists', () => {
  it('tightens a pre-existing loose file to 0600', async () => {
    mockQueryRaw.mockResolvedValueOnce([]);
    const outPath = join('reports', 'prompt-replay', 'sample-loose.json');
    mkdirSync(join(workDir, 'reports', 'prompt-replay'), { recursive: true });
    const file = join(workDir, outPath);
    writeFileSync(file, 'old sample', { mode: 0o644 });
    chmodSync(file, 0o644);
    await saveReplaySample({
      env: 'dev',
      ownerDiscordId: OWNER_ID,
      days: 7,
      outPath,
      outRoot: workDir,
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('tightens a pre-existing loose LEAF DIR to 0700 (mkdir mode only covers created dirs)', async () => {
    mockQueryRaw.mockResolvedValueOnce([]);
    const leaf = join(workDir, 'reports', 'prompt-replay');
    mkdirSync(leaf, { recursive: true, mode: 0o755 });
    expect(statSync(leaf).mode & 0o777).toBe(0o755);
    await saveReplaySample({ env: 'dev', ownerDiscordId: OWNER_ID, days: 7, outRoot: workDir });
    expect(statSync(leaf).mode & 0o777).toBe(0o700);
  });

  it('warns when mining was capped at MAX_ROWS (the window held more turns than saved)', async () => {
    mockQueryRaw.mockResolvedValueOnce(Array.from({ length: 2000 }, (_, i) => makeRow(`r${i}`, 1)));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await saveReplaySample({ env: 'dev', ownerDiscordId: OWNER_ID, days: 7, outRoot: workDir });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map(call => call.map(String).join(' ')).join('\n')).toContain(
      'MAX_ROWS'
    );
  });

  it('does not warn below the cap', async () => {
    mockQueryRaw.mockResolvedValueOnce([makeRow('a', 1)]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await saveReplaySample({ env: 'dev', ownerDiscordId: OWNER_ID, days: 7, outRoot: workDir });
    expect(warn).not.toHaveBeenCalled();
  });
});
