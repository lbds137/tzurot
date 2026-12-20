import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockPersonality } from '../test/mocks/fixtures/personality.js';
import type {
  HistoryDbRow,
  OwnerContext,
  PersonaDbRow,
  RebuildQueryDeps,
} from '../services/eval/promptRebuildQueries.js';
import {
  executeRebuildScript,
  formatRebuildConsoleSummary,
  parseRebuildScriptArgs,
  type SampleFileShape,
} from './rebuildPromptSample.js';

const OWNER_DISCORD_ID = '278863839632818186';
const FIXED_NOW = new Date('2026-07-16T12:00:00.000Z');

function makeHistoryRow(overrides: Partial<HistoryDbRow> = {}): HistoryDbRow {
  return {
    id: 'row-trigger-1',
    channel_id: 'chan-1',
    guild_id: 'guild-1',
    role: 'user',
    content: 'SECRET_USER_TEXT_NEVER_LOG',
    created_at: new Date('2026-07-16T10:00:00.000Z'),
    persona_id: 'owner-persona-1',
    personality_id: 'resp-1',
    discord_message_id: ['9001'],
    message_metadata: null,
    token_count: 10,
    persona_name: 'Victoria',
    persona_preferred_name: 'Vee',
    personality_name: 'Lyra',
    personality_slug: 'lyra',
    ...overrides,
  };
}

function makeDeps(overrides?: Partial<RebuildQueryDeps>): RebuildQueryDeps {
  const owner: OwnerContext = {
    internalUserId: 'internal-owner-1',
    username: 'vee_handle',
    timezone: 'UTC',
    ownerPersonaIds: new Set(['owner-persona-1']),
  };
  const personality = createMockPersonality({
    id: 'resp-1',
    name: 'Lyra',
    slug: 'lyra',
    model: 'glm-5.3',
    provider: 'zai-coding',
    temperature: 0.7,
    topP: 0.9,
    maxTokens: 1024,
  });

  return {
    resolveOwner: vi.fn<RebuildQueryDeps['resolveOwner']>().mockResolvedValue(owner),
    fetchHistoryCandidates: vi
      .fn<RebuildQueryDeps['fetchHistoryCandidates']>()
      .mockResolvedValue([makeHistoryRow()]),
    fetchTriggerForSampleTurn: vi
      .fn<RebuildQueryDeps['fetchTriggerForSampleTurn']>()
      .mockResolvedValue(makeHistoryRow()),
    fetchPriorWindow: vi.fn<RebuildQueryDeps['fetchPriorWindow']>().mockResolvedValue([
      makeHistoryRow({
        id: 'row-prior-1',
        role: 'assistant',
        content: 'Sibling reply text',
        created_at: new Date('2026-07-16T09:55:00.000Z'),
        personality_id: 'sibling-1',
        personality_name: 'Orion',
        personality_slug: 'orion',
      }),
    ]),
    fetchParticipantPersonas: vi
      .fn<RebuildQueryDeps['fetchParticipantPersonas']>()
      .mockResolvedValue(
        new Map<string, PersonaDbRow>([
          [
            'owner-persona-1',
            {
              id: 'owner-persona-1',
              name: 'Victoria',
              preferred_name: 'Vee',
              pronouns: 'she/her',
              content: 'Engineer',
            },
          ],
        ])
      ),
    loadPersonality: vi.fn<RebuildQueryDeps['loadPersonality']>().mockResolvedValue(personality),
    retrieveContextMemory: vi.fn().mockResolvedValue({
      memories: [
        { pageContent: 'Retrieved memory', metadata: { createdAt: '2026-07-10T00:00:00Z' } },
      ],
      facts: [{ statement: '{user} likes rooftop gardens.' }],
    }),
    dataSource: {
      getRosterBlurbsByIds: vi
        .fn()
        .mockResolvedValue(new Map([['sibling-1', 'Orion is an astronomer.']])),
      getRecentDaysDigest: vi.fn().mockResolvedValue({
        text: 'Yesterday we planned the greenhouse.',
        generatedAt: new Date('2026-07-16T08:00:00.000Z'),
        sourceEpoch: null,
      }),
      getContextEpoch: vi.fn().mockResolvedValue(undefined),
    },
    getRealMessagesDefault: vi.fn().mockReturnValue(false),
    ...overrides,
  };
}

describe('parseRebuildScriptArgs', () => {
  it('parses all flags and defaults cleanly', () => {
    const parsed = parseRebuildScriptArgs([
      '--owner',
      OWNER_DISCORD_ID,
      '--out',
      '/tmp/out.json',
      '--env',
      'local',
      '--days',
      '45',
      '--personalities',
      'lyra, orion',
      '--limit',
      '12',
      '--real-messages',
      'true',
      '--omit-enrichments',
      '--skip-embeddings',
      '--ai-worker-root',
      '/tmp/wt/services/ai-worker',
      '--source-ref',
      'abc1234',
    ]);
    expect(parsed).toEqual({
      ownerDiscordId: OWNER_DISCORD_ID,
      outPath: '/tmp/out.json',
      env: 'local',
      fromSamplePath: undefined,
      days: 45,
      personalitySlugs: ['lyra', 'orion'],
      limit: 12,
      realMessages: 'true',
      omitEnrichments: true,
      skipEmbeddings: true,
      aiWorkerRoot: '/tmp/wt/services/ai-worker',
      sourceRef: 'abc1234',
    });
  });

  it('accepts --no-enrichments and --no-embeddings aliases', () => {
    const parsed = parseRebuildScriptArgs([
      '--owner',
      OWNER_DISCORD_ID,
      '--out',
      '/tmp/out.json',
      '--no-enrichments',
      '--no-embeddings',
    ]);
    expect(parsed.omitEnrichments).toBe(true);
    expect(parsed.skipEmbeddings).toBe(true);
    expect(parsed.env).toBe('dev');
    expect(parsed.realMessages).toBe('auto');
  });

  it('rejects missing required flags, prod env, invalid real-messages, and unknown flags', () => {
    expect(() => parseRebuildScriptArgs(['--out', '/tmp/o.json'])).toThrow('--owner is required');
    expect(() => parseRebuildScriptArgs(['--owner', OWNER_DISCORD_ID])).toThrow(
      '--out is required'
    );
    expect(() =>
      parseRebuildScriptArgs(['--owner', OWNER_DISCORD_ID, '--out', '/tmp/o.json', '--env', 'prod'])
    ).toThrow('--env must be local | dev');
    expect(() =>
      parseRebuildScriptArgs([
        '--owner',
        OWNER_DISCORD_ID,
        '--out',
        '/tmp/o.json',
        '--real-messages',
        'maybe',
      ])
    ).toThrow('--real-messages must be auto | true | false');
    expect(() =>
      parseRebuildScriptArgs(['--owner', OWNER_DISCORD_ID, '--out', '/tmp/o.json', '--bogus'])
    ).toThrow('Unknown flag: --bogus');
  });
});

describe('executeRebuildScript', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'rebuild-prompt-sample-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('rebuilds owner-only history windows, drops windows with non-owner user rows, and writes 0700/0600 JSON', async () => {
    const outDir = join(workDir, 'nested');
    const outPath = join(outDir, 'rebuilt.json');
    const deps = makeDeps({
      fetchHistoryCandidates: vi
        .fn()
        .mockResolvedValue([
          makeHistoryRow({ id: 'contaminated-trigger' }),
          makeHistoryRow({ id: 'clean-trigger' }),
        ]),
      fetchPriorWindow: vi
        .fn()
        .mockResolvedValueOnce([
          makeHistoryRow({
            id: 'stranger-msg',
            role: 'user',
            persona_id: 'stranger-persona',
            content: 'STRANGER_CONTENT_MUST_BE_DROPPED',
          }),
        ])
        .mockResolvedValueOnce([
          makeHistoryRow({
            id: 'sibling-msg',
            role: 'assistant',
            personality_id: 'sibling-1',
            personality_name: 'Orion',
          }),
        ]),
    });

    const args = parseRebuildScriptArgs([
      '--owner',
      OWNER_DISCORD_ID,
      '--out',
      outPath,
      '--env',
      'dev',
      '--source-ref',
      'deadbeef',
    ]);
    const summary = await executeRebuildScript(args, deps, undefined, FIXED_NOW);

    expect(summary.rebuiltCount).toBe(1);
    expect(summary.droppedNonOwnerCount).toBe(1);
    expect(summary.blurbsPopulatedCount).toBe(1);
    expect(summary.digestPopulatedCount).toBe(1);
    expect(summary.newestTurnAgeHours).toBe(2);

    expect(statSync(outDir).mode & 0o777).toBe(0o700);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);

    const written = JSON.parse(readFileSync(outPath, 'utf-8')) as SampleFileShape;
    expect(written.turns).toHaveLength(1);
    expect(written.turns[0].id).toBe('clean-trigger');
    expect(written.turns[0].data.rebuildMeta).toMatchObject({
      source: 'history',
      ref: 'deadbeef',
      realMessagesEnabled: false,
      embeddingsUsed: true,
    });
    expect(written.turns[0].data.assembledPrompt?.messages?.[0]?.content).toContain(
      'Orion is an astronomer.'
    );
    expect(written.turns[0].data.assembledPrompt?.messages?.[1]?.content).toContain(
      'Yesterday we planned the greenhouse.'
    );

    const consoleLines = formatRebuildConsoleSummary(summary).join('\n');
    expect(consoleLines).not.toContain('SECRET_USER_TEXT_NEVER_LOG');
    expect(consoleLines).not.toContain(OWNER_DISCORD_ID);
    expect(consoleLines).toContain('Newest rebuilt turn: 2.0h old');
  });

  it('rebuilds from an exact --from-sample file, preserving llmConfig, inferring realMessagesMode, and skipping unowned/null turns', async () => {
    const exactPath = join(workDir, 'exact.json');
    const outPath = join(workDir, 'rebuilt-from-sample.json');
    const exactSample: SampleFileShape = {
      savedAt: '2026-07-16T11:00:00.000Z',
      env: 'dev',
      days: 7,
      turns: [
        {
          id: 'exact-skip-null',
          requestId: 'req-null',
          createdAt: '2026-07-16T09:00:00.000Z',
          personalityId: null,
          channelId: 'chan-1',
          guildId: null,
          model: 'glm-5.3',
          provider: 'zai-coding',
          durationMs: 500,
          data: {},
        },
        {
          id: 'exact-keep-1',
          requestId: 'req-1',
          createdAt: '2026-07-16T10:00:00.000Z',
          personalityId: 'resp-1',
          channelId: 'chan-1',
          guildId: 'guild-1',
          model: 'glm-5.3',
          provider: 'zai-coding',
          durationMs: 1200,
          data: {
            assembledPrompt: {
              messages: [
                { role: 'system', content: 'sys' },
                { role: 'user', content: 'prior' },
                { role: 'assistant', content: 'reply' },
                { role: 'user', content: 'now' },
              ],
            },
            llmConfig: {
              model: 'glm-5.3',
              provider: 'zai-coding',
              temperature: 0.55,
              maxTokens: 777,
              allParams: { thinking: 'high' },
            },
          },
        },
      ],
    };
    writeFileSync(exactPath, JSON.stringify(exactSample));

    const deps = makeDeps();
    const args = parseRebuildScriptArgs([
      '--owner',
      OWNER_DISCORD_ID,
      '--from-sample',
      exactPath,
      '--out',
      outPath,
      '--omit-enrichments',
      '--skip-embeddings',
    ]);
    const summary = await executeRebuildScript(args, deps, undefined, FIXED_NOW);

    expect(summary.rebuiltCount).toBe(1);
    expect(summary.skippedCount).toBe(1);
    expect(summary.blurbsPopulatedCount).toBe(0);
    expect(summary.digestPopulatedCount).toBe(0);
    expect(deps.retrieveContextMemory).not.toHaveBeenCalled();
    expect(deps.fetchTriggerForSampleTurn).toHaveBeenCalledWith({
      channelId: 'chan-1',
      createdAt: new Date('2026-07-16T10:00:00.000Z'),
      ownerPersonaIds: new Set(['owner-persona-1']),
    });

    const written = JSON.parse(readFileSync(outPath, 'utf-8')) as SampleFileShape;
    expect(written.days).toBe(7);
    expect(written.turns).toHaveLength(1);
    expect(written.turns[0].id).toBe('exact-keep-1');
    expect(written.turns[0].requestId).toBe('req-1');
    expect(written.turns[0].data.llmConfig).toEqual(exactSample.turns[1].data.llmConfig);
    expect(written.turns[0].data.rebuildMeta).toMatchObject({
      source: 'sample',
      realMessagesEnabled: true,
      embeddingsUsed: false,
    });
  });
});
