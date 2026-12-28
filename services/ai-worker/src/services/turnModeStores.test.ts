/**
 * One table per store, saying how each treats a turn's mode.
 *
 * A turn carries a `TurnMode` (`usesPast`, `leavesTrace`, `knowsYou`). It
 * decides what the turn may read from the past and whether the turn may leave
 * a trace. A store keeps conversation content only if someone has said, per
 * store, whether that write depends on the mode. The tables are that
 * statement; they live in `../test/turnStoreTables.ts`. The tests below hold
 * them to the code:
 *
 * - `STORED` has one row per Prisma model, keyed by `Prisma.ModelName`.
 * - `CACHED` has one row per Redis key prefix in `REDIS_KEY_PREFIXES`.
 * - `CONTEXT_READS` has one row per `ContextDataSource` method. A
 *   `needs-past` read is gated on `usesPast` in the context step.
 *
 * A `needs-trace` row names an existing behavioural test (`pinnedBy`). The
 * pin test checks that the file and title exist. It does not check that the
 * test asserts the behaviour, so a reviewer still reads each pin.
 *
 * NOT covered by these tables:
 * - Redis keys outside `REDIS_KEY_PREFIXES`, such as the `job-results` stream.
 * - Queue payloads.
 * - In-memory maps.
 */

import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import { JobType, REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type TurnMode } from '@tzurot/common-types/types/schemas/message';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { rawAssemblyInputsSchema } from '@tzurot/common-types/types/schemas/rawEnvelope';
import { buildContextStep } from '../jobs/handlers/pipeline/contextStepFactory.js';
import { type GenerationContext, type ResolvedConfig } from '../jobs/handlers/pipeline/types.js';
import { PrismaContextDataSource } from './context/PrismaContextDataSource.js';
import { type ContextDataSource } from './context/types.js';
import { CACHED, CONTEXT_READS, STORED } from '../test/turnStoreTables.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

const ALL_ON: TurnMode = { usesPast: true, leavesTrace: true, knowsYou: true };

// The digest and cross-channel settings are read through this mocked module.
const settings = vi.hoisted(() => ({
  recentDaysDigestEnabled: true as boolean,
  recentDaysDigestForEveryone: true as boolean,
  recentDaysDigestPersonalities: [] as string[],
  characterMemorySwitches: {} as Record<string, { recap?: 'on' | 'off' }>,
}));

vi.mock('@tzurot/common-types/services/SystemSettingsService', () => ({
  getSystemSetting: (key: string) => settings[key as keyof typeof settings],
}));

// Identity is an external boundary here. Only the two factories the step
// builds through are mocked, and they return plain functions (not vi.fn), so
// restoreAllMocks cannot strip their behaviour between cases.
vi.mock('@tzurot/identity', () => ({
  getOrCreateUserService: () => ({
    getOrCreateUser: async () => ({ userId: 'internal-user', defaultPersonaId: 'persona-default' }),
  }),
  getOrCreatePersonaResolver: () => ({
    resolve: async () => ({ config: { personaId: 'persona-1', preferredName: 'Ana' } }),
  }),
}));

const HARMLESS: Record<keyof ContextDataSource, () => unknown> = {
  getChannelHistoryWindow: () => ({
    messages: [],
    meta: {
      inScopeCount: 0,
      evicted: 0,
      take: 0,
      chunk: 0,
      headRowId: null,
      degraded: false,
    },
  }),
  getCrossChannelHistory: () => [],
  getMessageByDiscordId: () => null,
  findUserByDiscordId: () => null,
  findUserIdsByDiscordIds: async () => new Map<string, string>(),
  getPersonaIdsOwnedByDiscordIds: () => [],
  getDeniedMessageIdsForLiveCopies: () => [],
  getStoredTurnMessageIds: () => [],
  getUserTimezone: () => 'UTC',
  getContextEpoch: () => undefined,
  getPersonalityNamesByIds: () => new Map(),
  getRosterBlurbsByIds: () => new Map(),
  getUsableAssistantSummariesByTriggerIds: () => new Map(),
  getUserIdentitiesByDiscordIds: () => new Map(),
  getRecentDaysDigest: () => null,
};

const CONTEXT_METHODS = Object.keys(CONTEXT_READS) as (keyof ContextDataSource)[];
const NEEDS_PAST = CONTEXT_METHODS.filter(m => CONTEXT_READS[m] === 'needs-past');

const PERSONALITY: LoadedPersonality = {
  id: 'personality-123',
  name: 'TestBot',
  displayName: 'Test Bot',
  slug: 'testbot',
  ownerId: 'owner-uuid-test',
  systemPrompt: 'You are a helpful assistant.',
  model: 'anthropic/claude-sonnet-4',
  provider: 'openrouter',
  temperature: 0.7,
  maxTokens: 2000,
  contextWindowTokens: 8192,
  characterInfo: 'A helpful test personality',
  personalityTraits: 'Helpful, friendly',
  voiceEnabled: false,
};

/** Calls the spied prototype method has received, read through its mock state. */
function callsOf(method: keyof ContextDataSource): number {
  const spy = PrismaContextDataSource.prototype[method] as unknown as {
    mock: { calls: unknown[] };
  };
  return spy.mock.calls.length;
}

/** One envelope turn through the production step. Returns the process result. */
async function runTurn(turnMode: TurnMode | undefined): Promise<GenerationContext> {
  const step = buildContextStep({} as PrismaClient);
  const job = {
    id: 'job-table-1',
    timestamp: 1,
    data: {
      requestId: 'req-table-1',
      jobType: JobType.LLMGeneration,
      personality: PERSONALITY,
      message: 'hello',
      context: {
        kind: 'envelope',
        userId: 'user-456',
        userName: 'TestUser',
        channelId: 'channel-789',
        triggerMessageId: 'trigger-1',
        rawAssemblyInputs: rawAssemblyInputsSchema.parse({ rawMessageContent: 'live trigger' }),
        turnMode,
      },
      responseDestination: { type: 'discord', channelId: 'channel-789' },
    },
  } as unknown as Job<LLMGenerationJobData>;
  const config: ResolvedConfig = { effectivePersonality: PERSONALITY, configSource: 'personality' };
  return step.process({
    job,
    config,
    // Cross-channel history is on, so only the mode decides whether it is read.
    configOverrides: { crossChannelHistoryEnabled: true },
  } as unknown as GenerationContext);
}

beforeEach(() => {
  for (const method of CONTEXT_METHODS) {
    vi.spyOn(PrismaContextDataSource.prototype, method).mockImplementation((async () =>
      HARMLESS[method]()) as never);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('turn mode tables: keys match their source of truth', () => {
  it('STORED has one row per Prisma model', () => {
    expect(Object.keys(STORED).sort()).toEqual([...Object.values(Prisma.ModelName)].sort());
  });

  it('CACHED has one row per Redis key prefix', () => {
    expect(Object.keys(CACHED).sort()).toEqual(Object.keys(REDIS_KEY_PREFIXES).sort());
  });

  it('CONTEXT_READS has one row per PrismaContextDataSource method', () => {
    // PrismaContextDataSource has no private helpers: every prototype method is a
    // `ContextDataSource` read. A new private helper would appear here and fail.
    const methods = Object.getOwnPropertyNames(PrismaContextDataSource.prototype).filter(
      name => name !== 'constructor'
    );
    expect(Object.keys(CONTEXT_READS).sort()).toEqual(methods.sort());
  });
});

describe('turn mode tables: every pinnedBy resolves to an existing test', () => {
  const pinned: [string, { file: string; test: string }][] = [
    ...Object.entries(STORED),
    ...Object.entries(CACHED),
  ].flatMap(([name, rule]) =>
    rule.keeps === 'content' && rule.when === 'needs-trace' ? [[name, rule.pinnedBy]] : []
  );

  it('the table has needs-trace rows to check', () => {
    expect(pinned.map(([name]) => name).sort()).toEqual([
      'Memory',
      'MemoryFact',
      'PendingMemory',
      'PersonaPersonalityDigest',
    ]);
  });

  // The title is read from the source text by regex. Not handled: `it.each` and
  // `.concurrent` titles, escaped quotes inside a title, and commented-out tests.
  it.each(pinned)('%s is pinned by an existing test in services/ai-worker', (_name, pin) => {
    expect(pin.file.startsWith('services/ai-worker/')).toBe(true);
    const source = readFileSync(resolve(REPO_ROOT, pin.file), 'utf8');
    const titles = [...source.matchAll(/\b(?:it|test)\(\s*(['"`])(.*?)\1/g)].map(m => m[2]);
    expect(titles).toContain(pin.test);
  });
});

describe.each([
  { name: 'all on', turnMode: ALL_ON, past: true },
  {
    name: 'usesPast on, leavesTrace off',
    turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
    past: true,
  },
  {
    name: 'usesPast off',
    turnMode: { usesPast: false, leavesTrace: true, knowsYou: true },
    past: false,
  },
  { name: 'absent', turnMode: undefined, past: false },
])('a turn with $name', mode => {
  it('reads the channel window and still completes', async () => {
    const result = await runTurn(mode.turnMode);
    expect(result.preparedContext).toBeDefined();
    expect(callsOf('getChannelHistoryWindow')).toBe(1);
  });

  it.each(NEEDS_PAST)('reads %s only when usesPast allows it', async method => {
    const result = await runTurn(mode.turnMode);
    expect(result.preparedContext).toBeDefined();
    expect(callsOf(method) > 0).toBe(mode.past);
  });
});
