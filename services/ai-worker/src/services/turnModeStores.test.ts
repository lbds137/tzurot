/**
 * One table per store, saying how each treats a turn's mode.
 *
 * A turn carries a `TurnMode` (`usesPast`, `leavesTrace`, `knowsYou`). It
 * decides what the turn may read from the past and whether the turn may leave
 * a trace. A store keeps conversation content only if someone has said, per
 * store, whether that write depends on the mode. These tables are that
 * statement, and the tests below hold it to the code:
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

/** Who a store's writes answer to, with the evidence that holds it there. */
type StoreRule =
  /** No content or ids from a conversation turn. */
  | { keeps: 'nothing' }
  /** Message, job or row ids, counters or timings only. */
  | { keeps: 'ids' }
  /** Holds text or something derived from it, whatever the mode. */
  | { keeps: 'content'; when: 'every-mode'; why: string }
  /** Written only when the turn may leave a trace. */
  | {
      keeps: 'content';
      when: 'needs-trace';
      pinnedBy: { file: string; test: string };
    };

const PIN_MEMORY = {
  file: 'services/ai-worker/src/services/turnModeChain.seam.test.ts',
  test: 'writes no memory for a reroll whose job mode leaves no trace',
};
const PIN_PENDING_MEMORY = {
  file: 'services/ai-worker/src/services/ConversationalRAGService.test.ts',
  test: 'builds no skipped-author memory when the survivor leaves no trace, whatever the skipped authors are',
};
// A fact is extracted only from saved memory rows, so what holds it back is that no memory is saved.
const PIN_MEMORY_FACT = {
  file: 'services/ai-worker/src/services/turnModeChain.seam.test.ts',
  test: 'reads no memory or facts, and writes none, under a merged no-past, no-trace job with a permissive skipped person',
};
const PIN_PERSONA_DIGEST = {
  file: 'services/ai-worker/src/services/recentDaysDigest/recentDaysDigestGeneration.component.test.ts',
  test: 'applies the stored turnMode to the window',
};

/**
 * Every Prisma model. `Persona` and `UserFeedback` hold user-typed text that is
 * not a conversation turn, so they are `nothing`.
 */
const STORED: Record<Prisma.ModelName, StoreRule> = {
  // Conversation content, written only when the turn may leave a trace.
  Memory: { keeps: 'content', when: 'needs-trace', pinnedBy: PIN_MEMORY },
  PendingMemory: { keeps: 'content', when: 'needs-trace', pinnedBy: PIN_PENDING_MEMORY },
  MemoryFact: { keeps: 'content', when: 'needs-trace', pinnedBy: PIN_MEMORY_FACT },
  PersonaPersonalityDigest: {
    keeps: 'content',
    when: 'needs-trace',
    pinnedBy: PIN_PERSONA_DIGEST,
  },
  // Conversation content, kept whatever the mode.
  ConversationHistory: {
    keeps: 'content',
    when: 'every-mode',
    why: "The reply needs its channel's recent messages; the digest and other-channel queries exclude no-trace rows by their recorded mode.",
  },
  JobResult: {
    keeps: 'content',
    when: 'every-mode',
    why: 'Holds the reply until delivery, whatever the mode.',
  },
  LlmDiagnosticLog: {
    keeps: 'content',
    when: 'every-mode',
    why: 'A 7-day debugging copy of the request and response, kept so a failure can be diagnosed.',
  },
  ExportJob: {
    keeps: 'content',
    when: 'every-mode',
    why: "The user's own export of their data, produced on request.",
  },
  // Ids, counters and timings.
  SyncTombstone: { keeps: 'ids' },
  UsageLog: { keeps: 'ids' },
  CommandEvent: { keeps: 'ids' },
  ReleaseDeliveryLog: { keeps: 'ids' },
  RetentionPurgeLog: { keeps: 'ids' },
  ImportJob: { keeps: 'ids' },
  // Configuration, credentials, settings, and user-typed text that is not a turn.
  User: { keeps: 'nothing' },
  AdminSettings: { keeps: 'nothing' },
  UserApiKey: { keeps: 'nothing' },
  Persona: { keeps: 'nothing' },
  SystemPrompt: { keeps: 'nothing' },
  LlmConfig: { keeps: 'nothing' },
  PersonalityDefaultConfig: { keeps: 'nothing' },
  PersonalityVisionDefaultConfig: { keeps: 'nothing' },
  TtsConfig: { keeps: 'nothing' },
  PersonalityDefaultTtsConfig: { keeps: 'nothing' },
  Personality: { keeps: 'nothing' },
  PersonalityOwner: { keeps: 'nothing' },
  PersonalityAlias: { keeps: 'nothing' },
  UserPersonalityConfig: { keeps: 'nothing' },
  UserPersonaHistoryConfig: { keeps: 'nothing' },
  ChannelSettings: { keeps: 'nothing' },
  ShapesPersonaMapping: { keeps: 'nothing' },
  DenylistedEntity: { keeps: 'nothing' },
  UserCredential: { keeps: 'nothing' },
  ReleaseAnnouncement: { keeps: 'nothing' },
  UserFeedback: { keeps: 'nothing' },
  SecretRotation: { keeps: 'nothing' },
  UserGuildInfo: { keeps: 'nothing' },
};

/** Every Redis key prefix in `REDIS_KEY_PREFIXES`. */
const CACHED: Record<keyof typeof REDIS_KEY_PREFIXES, StoreRule> = {
  // Reply, transcript, description or audio content, kept whatever the mode.
  JOB_RESULT: {
    keeps: 'content',
    when: 'every-mode',
    why: 'Holds the reply until delivery, whatever the mode.',
  },
  VOICE_TRANSCRIPT: {
    keeps: 'content',
    when: 'every-mode',
    why: 'Transcript of a voice message the turn was built from.',
  },
  VISION_CANONICAL: {
    keeps: 'content',
    when: 'every-mode',
    why: 'A description of an attachment, shared across turns, so kept whatever the mode.',
  },
  TTS_AUDIO: {
    keeps: 'content',
    when: 'every-mode',
    why: 'Synthesized reply audio until delivery, whatever the mode.',
  },
  MULTI_TAG_ENTRY: {
    keeps: 'content',
    when: 'every-mode',
    why: "Coordinator state for a multi-character reply: holds the user's message text until every slot delivers.",
  },
  SINGLE_JOB_CONTEXT: {
    keeps: 'content',
    when: 'every-mode',
    why: "Delivery context of a reply in flight: holds the user's message text until the reply is sent.",
  },
  // Ids, counters and timings.
  WEBHOOK_MESSAGE: { keeps: 'ids' },
  VISION_INFLIGHT: { keeps: 'ids' },
  VISION_FAILURE: { keeps: 'ids' },
  REQUEST_DEDUP: { keeps: 'ids' },
  RATE_LIMIT: { keeps: 'ids' },
  INCOGNITO: { keeps: 'ids' },
  FRESH: { keeps: 'ids' },
  SESSION_MSG_INDEX: { keeps: 'ids' },
  PROCESSED_MESSAGE: { keeps: 'ids' },
  MULTI_TAG_JOB_INDEX: { keeps: 'ids' },
  MULTI_TAG_SOURCE_INDEX: { keeps: 'ids' },
  MULTI_TAG_STALE_JOBS: { keeps: 'ids' },
  MULTI_TAG_SLOT_DELIVERED: { keeps: 'ids' },
  MULTI_TAG_SYNTHETIC_TIMEOUT: { keeps: 'ids' },
  FEEDBACK_DAILY: { keeps: 'ids' },
  // Settings, credentials, cooldowns and sentinels.
  OPENROUTER_MODELS: { keeps: 'nothing' },
  SESSION: { keeps: 'nothing' },
  MULTI_TAG_DM_BACKFILL_TRIED: { keeps: 'nothing' },
  MEMORY_PREVIEW_TOKEN: { keeps: 'nothing' },
  MEMORY_PURGE_TOKEN: { keeps: 'nothing' },
  ACCOUNT_DELETE_TOKEN: { keeps: 'nothing' },
  FEEDBACK_COOLDOWN: { keeps: 'nothing' },
  CATALOG_DRIFT_SENTINEL: { keeps: 'nothing' },
  OWNER_ALERT_SENTINEL: { keeps: 'nothing' },
};

/** Every `ContextDataSource` read a turn makes while building its context. */
const CONTEXT_READS: Record<keyof ContextDataSource, 'every-mode' | 'needs-past'> = {
  getChannelHistoryWindow: 'every-mode',
  getCrossChannelHistory: 'needs-past',
  getMessageByDiscordId: 'every-mode',
  findUserByDiscordId: 'every-mode',
  getPersonaIdsOwnedByDiscordIds: 'every-mode',
  getDeniedMessageIdsForLiveCopies: 'every-mode',
  getUserTimezone: 'every-mode',
  getContextEpoch: 'every-mode',
  getPersonalityNamesByIds: 'every-mode',
  getRosterBlurbsByIds: 'every-mode',
  // Shortens replies already in this channel's window, so it is not a read of the past.
  getUsableAssistantSummariesByTriggerIds: 'every-mode',
  getUserIdentitiesByDiscordIds: 'every-mode',
  getRecentDaysDigest: 'needs-past',
};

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
    getOrCreateUsersInBatch: async () => new Map<string, string>(),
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
  getPersonaIdsOwnedByDiscordIds: () => [],
  getDeniedMessageIdsForLiveCopies: () => [],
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

  it.each(pinned)('%s is pinned by an existing test in services/ai-worker', (_name, pin) => {
    expect(pin.file.startsWith('services/ai-worker/')).toBe(true);
    const source = readFileSync(resolve(REPO_ROOT, pin.file), 'utf8');
    expect(source).toContain(`'${pin.test}'`);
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
