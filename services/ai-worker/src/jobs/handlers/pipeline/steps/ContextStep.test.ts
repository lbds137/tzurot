/**
 * ContextStep Unit Tests
 *
 * After the thin-envelope cutover every job is `kind: 'envelope'` (thin) and ALL
 * prompt surfaces — conversation history, references, participants, guild info,
 * the rewritten message — come from the worker-side ContextAssembler, applied onto
 * jobContext by the step. Non-envelope jobs fail loud. Tests therefore drive
 * behaviour by configuring `assembleCore`'s output, not the job's legacy fields
 * (which the bot no longer ships).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Job } from 'bullmq';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { JobType } from '@tzurot/common-types/constants/queue';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { ContextStep, reTranscribeExtendedContextVoice } from './ContextStep.js';
import { ContextAssembler } from '../../../../services/context/ContextAssembler.js';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import type { GenerationContext, ResolvedConfig } from '../types.js';

// Use vi.hoisted to create mock functions before they're used in vi.mock
const {
  mockExtractParticipants,
  mockTranscribeAudio,
  mockLogger,
  settingsState,
  mockEmojiDescribeWithFallback,
  mockEmojiHasCachedFailure,
  mockEmojiAssetStore,
} = vi.hoisted(() => ({
  mockExtractParticipants: vi.fn(),
  mockTranscribeAudio: vi.fn(),
  // Module-level mock logger so tests can assert call shape on warn/info
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  settingsState: {
    rosterBlurbEnabled: false,
    recentDaysDigestEnabled: false,
    recentDaysDigestForEveryone: false,
    recentDaysDigestPersonalities: [] as string[],
    characterMemorySwitches: {} as Record<string, { recap?: 'on' | 'off' }>,
    emojiVisionEnabled: true,
  },
  // The emoji-legend describe seam (the fallback-chain entry) and its two
  // collaborators, mocked so the hook tests can run the REAL trigger while
  // faking only the model boundary.
  mockEmojiDescribeWithFallback: vi.fn(),
  mockEmojiHasCachedFailure: vi.fn(),
  mockEmojiAssetStore: { getManyBySnowflakes: vi.fn().mockResolvedValue([]) },
}));

// Mock common-types logger — use the hoisted mockLogger so tests can inspect
// log calls for race-window telemetry assertions.
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

vi.mock('../../../utils/conversationUtils.js', () => ({
  extractParticipants: mockExtractParticipants,
}));

vi.mock('../../../../services/multimodal/AudioProcessor.js', () => ({
  transcribeAudio: mockTranscribeAudio,
}));

// The roster-blurb feature switch. Defaults OFF so every pre-existing test in
// this file sees the shipped default (no fetch, no behaviour change); the
// blurb suite flips it per test. Hoisted rather than a plain `let` — the mock
// factory runs at import time, which is before a module-level `let` initializes.
vi.mock('@tzurot/common-types/services/SystemSettingsService', () => ({
  getSystemSetting: (key: string) =>
    key in settingsState ? settingsState[key as keyof typeof settingsState] : undefined,
}));

// The emoji-legend collaborator modules, overridden on top of their actual
// implementations so the rest of the import graph stays real.
vi.mock('../../../../services/multimodal/AssetDescriptionStore.js', async importOriginal => {
  const actual =
    await importOriginal<
      typeof import('../../../../services/multimodal/AssetDescriptionStore.js')
    >();
  return { ...actual, getAssetDescriptionStore: () => mockEmojiAssetStore };
});
vi.mock('../../../../services/multimodal/describeImageWithFallback.js', () => ({
  describeImageWithFallback: mockEmojiDescribeWithFallback,
}));
vi.mock('../../../../services/multimodal/visionDescribeGates.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../../../../services/multimodal/visionDescribeGates.js')>();
  return { ...actual, hasHonouredCachedFailure: mockEmojiHasCachedFailure };
});

const TEST_PERSONALITY: LoadedPersonality = {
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

function createValidJobData(overrides: Partial<LLMGenerationJobData> = {}): LLMGenerationJobData {
  return {
    requestId: 'test-req-001',
    jobType: JobType.LLMGeneration,
    personality: TEST_PERSONALITY,
    message: 'Hello, how are you?',
    context: {
      kind: 'envelope',
      userId: 'user-456',
      userName: 'TestUser',
      channelId: 'channel-789',
    },
    responseDestination: {
      type: 'discord',
      channelId: 'channel-789',
    },
    ...overrides,
  };
}

function createMockJob(data: Partial<LLMGenerationJobData> = {}): Job<LLMGenerationJobData> {
  return {
    id: 'job-123',
    data: createValidJobData(data),
  } as Job<LLMGenerationJobData>;
}

const config: ResolvedConfig = {
  effectivePersonality: TEST_PERSONALITY,
  configSource: 'personality',
};

/**
 * The shape `ContextAssembler.assembleCore` returns. Overridable per test; the
 * step applies all of these onto jobContext, so this — not the job's context —
 * is what downstream timestamp/participant logic sees.
 */
function makeAssembled(overrides: Record<string, unknown> = {}) {
  return {
    userInternalId: 'uid-internal',
    activePersonaId: 'persona-asm',
    activePersonaName: 'AsmPersona',
    userTimezone: 'America/New_York',
    contextEpoch: undefined,
    history: [] as unknown[],
    referencedMessages: undefined,
    messageContent: 'assembled message content',
    referencedChannels: undefined,
    crossChannelHistory: undefined,
    participantGuildInfo: undefined,
    activePersonaGuildInfo: undefined,
    ...overrides,
  };
}

/** A ContextStep whose assembler returns `makeAssembled(overrides)`. */
function envelopeStep(overrides: Record<string, unknown> = {}) {
  const assembled = makeAssembled(overrides);
  const assembleCore = vi.fn().mockResolvedValue(assembled);
  return { step: new ContextStep({ assembleCore } as never), assembleCore, assembled };
}

/** A `kind: 'envelope'` job; contextOverrides merge into the context. */
function envelopeJob(contextOverrides: Record<string, unknown> = {}): Job<LLMGenerationJobData> {
  return createMockJob({
    context: {
      kind: 'envelope',
      userId: 'user-456',
      rawAssemblyInputs: { rawMessageContent: 'raw' },
      ...contextOverrides,
    } as never,
  });
}

describe('ContextStep', () => {
  let step: ContextStep;

  beforeEach(() => {
    vi.clearAllMocks();
    step = new ContextStep();

    // Default mock implementations
    mockExtractParticipants.mockReturnValue([]);
  });

  it('should have correct name', () => {
    expect(step.name).toBe('ContextPreparation');
  });

  describe('envelope contract', () => {
    it("throws on a job that is not kind:'envelope' (legacy shapes unsupported)", async () => {
      const { step: envStep } = envelopeStep();
      // No kind on the context → legacy shape.
      const job = createMockJob({ context: { userId: 'u' } as never });

      await expect(envStep.process({ job, startTime: Date.now(), config })).rejects.toThrow(
        "context.kind 'envelope'"
      );
    });

    it("throws on an explicit kind:'legacy' job", async () => {
      const { step: envStep } = envelopeStep();
      const job = createMockJob({ context: { kind: 'legacy', userId: 'u' } as never });

      await expect(envStep.process({ job, startTime: Date.now(), config })).rejects.toThrow(
        "context.kind 'envelope'"
      );
    });

    it("throws on a kind:'envelope' job when no assembler is wired", async () => {
      const noAssemblerStep = new ContextStep();
      const job = envelopeJob();

      await expect(noAssemblerStep.process({ job, startTime: Date.now(), config })).rejects.toThrow(
        'requires a wired ContextAssembler'
      );
    });
  });

  describe('envelope context assembly', () => {
    it('builds context from the assembler', async () => {
      const {
        step: envStep,
        assembleCore,
        assembled,
      } = envelopeStep({
        history: [
          {
            role: MessageRole.User,
            content: 'assembled history',
            createdAt: new Date('2026-01-02T00:00:00Z'),
            personaId: 'persona-asm',
            discordMessageId: ['m1'],
          },
        ],
        referencedMessages: [{ referenceNumber: 1, content: 'ref', authorName: 'A' }],
      });
      const job = envelopeJob();

      const result = await envStep.process({ job, startTime: Date.now(), config });

      expect(assembleCore).toHaveBeenCalled();
      // History is sourced from the assembler, createdAt normalized Date → ISO.
      expect(result.preparedContext?.rawConversationHistory).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            content: 'assembled history',
            createdAt: '2026-01-02T00:00:00.000Z',
          }),
        ])
      );
      // jobContext re-sourced in place for the downstream conversationContextBuilder.
      expect(job.data.context.referencedMessages).toBe(assembled.referencedMessages);
      expect(job.data.context.activePersonaId).toBe('persona-asm');
      expect(job.data.context.userTimezone).toBe('America/New_York');
      // The worker-rewritten content drives generation.
      expect(job.data.message).toBe('assembled message content');
      expect(result.preparedContext).toBeDefined();
    });

    it('adopts the assembled guild surfaces when the envelope carries the raw sources', async () => {
      const assembledGuildMap = { 'persona-555': { roles: ['Admin'] } };
      const assembledActive = { roles: ['Mod'] };
      const { step: envStep } = envelopeStep({
        participantGuildInfo: assembledGuildMap,
        activePersonaGuildInfo: assembledActive,
      });
      const job = envelopeJob({
        rawAssemblyInputs: {
          rawMessageContent: 'raw',
          rawParticipantGuildInfo: { 'discord:555': { roles: ['Admin'] } },
          rawActiveGuildMemberInfo: { roles: ['Mod'] },
        },
        // Payload copies (ignored — the envelope omits them, here only to prove
        // the assembled values win when the raw sources are present).
        participantGuildInfo: { 'persona-555': { roles: ['Admin'] } },
        activePersonaGuildInfo: { roles: ['Mod'] },
      });

      await envStep.process({ job, startTime: Date.now(), config });

      expect(job.data.context.participantGuildInfo).toBe(assembledGuildMap);
      expect(job.data.context.activePersonaGuildInfo).toBe(assembledActive);
    });

    it('preserves the payload guild surfaces when the envelope lacks the raw sources (DM case)', async () => {
      // No raw guild fields (e.g. a DM) → assembler derives undefined; the guard
      // must NOT clobber the payload copies with that undefined.
      const { step: envStep } = envelopeStep({
        participantGuildInfo: undefined,
        activePersonaGuildInfo: undefined,
      });
      const payloadGuild = { 'persona-9': { roles: ['Keeper'] } };
      const payloadActive = { roles: ['Elder'] };
      const job = envelopeJob({
        participantGuildInfo: payloadGuild,
        activePersonaGuildInfo: payloadActive,
      });

      await envStep.process({ job, startTime: Date.now(), config });

      expect(job.data.context.participantGuildInfo).toBe(payloadGuild);
      expect(job.data.context.activePersonaGuildInfo).toBe(payloadActive);
    });

    it('nulls activePersonaId in jobContext when the assembler returns null (weigh-in)', async () => {
      const { step: envStep } = envelopeStep({ activePersonaId: null, activePersonaName: null });
      const job = envelopeJob({ isWeighIn: true });

      await envStep.process({ job, startTime: Date.now(), config });

      expect(job.data.context.activePersonaId).toBeUndefined();
      expect(job.data.context.activePersonaName).toBeUndefined();
    });

    it('propagates assembleCore errors as job failures', async () => {
      const assembleCore = vi.fn().mockRejectedValue(new Error('assembler boom'));
      const envStep = new ContextStep({ assembleCore } as never);
      const job = envelopeJob();

      await expect(envStep.process({ job, startTime: Date.now(), config })).rejects.toThrow(
        'assembler boom'
      );
    });

    it('flows a non-undefined assembler crossChannelHistory through to preparedContext', async () => {
      const crossChannelHistory = [
        {
          channelEnvironment: {
            type: 'dm' as const,
            channel: { id: 'dm-1', name: 'DM', type: 'dm' },
          },
          messages: [
            {
              id: 'msg-cross-1',
              role: MessageRole.User,
              content: 'DM message',
              createdAt: '2024-01-01T08:00:00Z',
              personaName: 'Alice',
              tokenCount: 5,
            },
          ],
        },
      ];
      const { step: envStep } = envelopeStep({ crossChannelHistory });
      const job = envelopeJob();

      const result = await envStep.process({ job, startTime: Date.now(), config });

      expect(job.data.context.crossChannelHistory).toBe(crossChannelHistory);
      expect(result.preparedContext?.crossChannelHistory).toHaveLength(1);
    });

    it('logs the assembly with counts only (no content)', async () => {
      const { step: envStep } = envelopeStep({
        history: [{ role: MessageRole.User, content: 'h', createdAt: new Date() }],
        referencedMessages: [{ referenceNumber: 1, content: 'ref', authorName: 'A' }],
      });
      const job = envelopeJob();

      await envStep.process({ job, startTime: Date.now(), config });

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'envelope',
          historyLength: 1,
          referencedCount: 1,
          crossChannelGroups: 0,
        }),
        'Context assembled'
      );
    });

    it('logs zero counts when the assembler returns undefined ref/cross-channel surfaces', async () => {
      const { step: envStep } = envelopeStep({
        referencedMessages: undefined,
        crossChannelHistory: undefined,
      });
      const job = envelopeJob();

      await envStep.process({ job, startTime: Date.now(), config });

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ referencedCount: 0, crossChannelGroups: 0 }),
        'Context assembled'
      );
    });
  });

  describe('mention scope through the real assembler chain', () => {
    // The REAL ContextAssembler + REAL participant extraction, with only the
    // DB/identity seams mocked: the mention rewrite and the participants list
    // must agree on one participant rule, so this chain runs both ends.
    const MENTION_DISCORD_ID = '700700700700700700';
    const MENTIONED_USERNAME = 'stranger';
    const MENTIONED_DISPLAY = 'Stranger Display';

    function assemblerDeps(
      historyRows: Record<string, unknown>[],
      overrides: { findUserByDiscordId?: () => Promise<unknown> } = {}
    ) {
      return {
        dataSource: {
          getChannelHistoryWindow: vi.fn().mockResolvedValue({
            messages: historyRows,
            meta: {
              inScopeCount: historyRows.length,
              evicted: 0,
              take: historyRows.length,
              chunk: 0,
              headRowId: (historyRows[0]?.id as string | undefined) ?? null,
              degraded: false,
            },
          }),
          getCrossChannelHistory: vi.fn().mockResolvedValue([]),
          getUserTimezone: vi.fn().mockResolvedValue('UTC'),
          getContextEpoch: vi.fn().mockResolvedValue(undefined),
          getMessageByDiscordId: vi.fn().mockResolvedValue(null),
          findUserByDiscordId: overrides.findUserByDiscordId ?? vi.fn().mockResolvedValue(null),
          findUserIdsByDiscordIds: vi.fn().mockResolvedValue(new Map()),
          getPersonalityNamesByIds: vi.fn().mockResolvedValue(new Map()),
          getUserIdentitiesByDiscordIds: vi.fn().mockResolvedValue(new Map()),
          getDeniedMessageIdsForLiveCopies: vi.fn().mockResolvedValue([]),
          getStoredTurnMessageIds: vi.fn().mockResolvedValue([]),
        },
        userService: {
          getOrCreateUser: vi.fn().mockResolvedValue({ userId: 'internal-1' }),
        },
        personaResolver: {
          resolve: vi.fn(async (discordUserId: string) =>
            discordUserId === MENTION_DISCORD_ID
              ? { config: { personaId: 'persona-mentioned', preferredName: 'Chosen Name' } }
              : { config: { personaId: 'persona-active', preferredName: 'Active One' } }
          ),
        },
        guildInfoRecorder: { record: vi.fn().mockResolvedValue(undefined) },
      };
    }

    async function runChain(
      historyRows: Record<string, unknown>[] = [],
      overrides: Parameters<typeof assemblerDeps>[1] = {},
      rawAssemblyInputs: Record<string, unknown> = {
        rawMessageContent: `hey <@${MENTION_DISCORD_ID}> over here`,
        rawMentionedUsers: [
          {
            discordId: MENTION_DISCORD_ID,
            username: MENTIONED_USERNAME,
            displayName: MENTIONED_DISPLAY,
          },
        ],
      }
    ) {
      // ContextStep's participant extraction runs through the mocked
      // conversationUtils — delegate it to the real rule so both ends of the
      // chain read one membership definition.
      const real = await vi.importActual<typeof import('../../../utils/participantUtils.js')>(
        '../../../utils/participantUtils.js'
      );
      mockExtractParticipants.mockImplementation(real.extractParticipants);

      const assembler = new ContextAssembler(
        assemblerDeps(historyRows, overrides) as unknown as ConstructorParameters<
          typeof ContextAssembler
        >[0]
      );
      const chainStep = new ContextStep(assembler as never);
      const job = envelopeJob({ channelId: 'channel-789', rawAssemblyInputs });
      const result = await chainStep.process({ job, startTime: Date.now(), config });
      return { job, result };
    }

    it('rewrites a mentioned non-participant to the Discord name and keeps them off the participants list', async () => {
      const { job, result } = await runChain([]);

      expect(job.data.message).toBe(`hey @${MENTIONED_DISPLAY} over here`);
      expect((result.preparedContext?.participants ?? []).map(p => p.personaId)).toEqual([
        'persona-active',
      ]);
    });

    it('uses the preferred persona name and one participants entry once the person has a history row', async () => {
      const row = {
        id: 'db-1',
        role: MessageRole.User,
        content: 'hi from before',
        createdAt: new Date('2026-06-01T00:00:00Z'),
        personaId: 'persona-mentioned',
        personaName: 'Chosen Name',
        discordMessageId: ['d-1'],
      };
      // The mentioned person has an account.
      const { job, result } = await runChain([row], {
        findUserByDiscordId: vi.fn().mockResolvedValue({ id: 'internal-m', username: 'mentioned' }),
      });

      expect(job.data.message).toBe('hey @Chosen Name over here');
      const ids = (result.preparedContext?.participants ?? []).map(p => p.personaId);
      expect(ids).toContain('persona-active');
      expect(ids.filter(id => id === 'persona-mentioned')).toHaveLength(1);
    });

    it('keeps an anonymous-turn row from earning the preferred name or a participants entry', async () => {
      const row = {
        id: 'db-2',
        role: MessageRole.User,
        content: 'anonymous turn',
        createdAt: new Date('2026-06-01T00:00:00Z'),
        personaId: 'persona-mentioned',
        personaName: 'Chosen Name',
        discordMessageId: ['d-2'],
        messageMetadata: { turnMode: { usesPast: true, leavesTrace: false, knowsYou: false } },
      };
      const { job, result } = await runChain([row]);

      expect(job.data.message).toBe(`hey @${MENTIONED_DISPLAY} over here`);
      expect((result.preparedContext?.participants ?? []).map(p => p.personaId)).toEqual([
        'persona-active',
      ]);
    });

    it('resolves an out-of-map non-participant via the DB fallback to the username', async () => {
      const dbFallback = vi.fn().mockResolvedValue({ id: 'internal-9', username: 'db-stranger' });
      const { job, result } = await runChain(
        [],
        { findUserByDiscordId: dbFallback },
        {
          rawMessageContent: `hey <@${MENTION_DISCORD_ID}> over here`,
          rawMentionedUsers: [],
        }
      );

      expect(job.data.message).toBe('hey @db-stranger over here');
      expect((result.preparedContext?.participants ?? []).map(p => p.personaId)).toEqual([
        'persona-active',
      ]);
    });
  });

  describe('process', () => {
    it('should throw error if config is missing', async () => {
      const context: GenerationContext = {
        job: envelopeJob(),
        startTime: Date.now(),
        // No config
      };

      await expect(step.process(context)).rejects.toThrow('ConfigStep must run before ContextStep');
    });

    it('should prepare empty context when the assembler returns no history', async () => {
      const { step: envStep } = envelopeStep({ history: [] });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(result.preparedContext).toBeDefined();
      expect(result.preparedContext?.rawConversationHistory).toEqual([]);
      expect(result.preparedContext?.participants).toEqual([]);
      expect(result.preparedContext?.oldestHistoryTimestamp).toBeUndefined();
    });

    it('wires reTranscribeVoiceViaStt through to the STT helper (extended-context voice)', async () => {
      const attachment = {
        url: 'https://cdn.discord/voice.ogg',
        contentType: 'audio/ogg',
      } as unknown as AttachmentMetadata;
      mockTranscribeAudio.mockResolvedValue({ text: 'recovered transcript' });

      // The assembler invokes the callback the step wired in, exercising
      // sourceHistory's reTranscribeVoiceViaStt → reTranscribeExtendedContextVoice
      // path (otherwise dead under a mocked assembler that never calls back).
      let calledText: string | null = 'unset';
      const assembleCore = vi.fn().mockImplementation(async (_ctx, _pers, _ovr, opts) => {
        calledText = await opts.reTranscribeVoiceViaStt(attachment);
        return makeAssembled();
      });
      const envStep = new ContextStep({ assembleCore } as never);

      await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(calledText).toBe('recovered transcript');
      // No sttDispatch on the test context → the helper defaults to voice-engine.
      expect(mockTranscribeAudio).toHaveBeenCalledWith(attachment, { provider: 'voice-engine' });
    });

    it('should call extractParticipants with the assembled history + active persona', async () => {
      const history = [
        { role: MessageRole.User, content: 'Hello', personaId: 'user-1', personaName: 'Alice' },
        {
          role: MessageRole.Assistant,
          content: 'Hi there',
          personaId: 'bot-1',
          personaName: 'TestBot',
        },
      ];
      mockExtractParticipants.mockReturnValue([
        { personaId: 'user-1', personaName: 'Alice', isActive: false },
        { personaId: 'bot-1', personaName: 'TestBot', isActive: true },
      ]);
      const { step: envStep } = envelopeStep({
        history,
        activePersonaId: 'bot-1',
        activePersonaName: 'TestBot',
      });

      await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      // History entries are normalized (createdAt Date → ISO; absent stays undefined).
      expect(mockExtractParticipants).toHaveBeenCalledWith(
        history.map(h => ({ ...h, createdAt: undefined })),
        'bot-1',
        'TestBot'
      );
    });

    it('should calculate oldest timestamp from the assembled history', async () => {
      const { step: envStep } = envelopeStep({
        history: [
          { role: MessageRole.User, content: 'First', createdAt: '2024-01-01T12:00:00Z' },
          { role: MessageRole.Assistant, content: 'Second', createdAt: '2024-01-01T12:05:00Z' },
          { role: MessageRole.User, content: 'Third', createdAt: '2024-01-01T12:10:00Z' },
        ],
      });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
        new Date('2024-01-01T12:00:00Z').getTime()
      );
    });

    it('should handle messages without timestamps', async () => {
      const { step: envStep } = envelopeStep({
        history: [
          { role: MessageRole.User, content: 'First' }, // No createdAt
          { role: MessageRole.Assistant, content: 'Second', createdAt: '2024-01-01T12:05:00Z' },
        ],
      });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      // Should only use the message with timestamp
      expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
        new Date('2024-01-01T12:05:00Z').getTime()
      );
    });

    it('nonHistoryOldestTimestamp: current-channel history timestamps must NOT leak into it', async () => {
      // The field feeds the PESSIMISTIC side of the STM/LTM cutoff; folding
      // history times back in would silently re-widen the exclusion the exact
      // shipped-boundary mode exists to avoid.
      const { step: envStep } = envelopeStep({
        history: [
          { role: MessageRole.User, content: 'ancient', createdAt: '2023-06-01T00:00:00Z' },
        ],
        referencedMessages: [
          {
            referenceNumber: 1,
            content: 'ref',
            authorName: 'A',
            timestamp: '2024-02-01T00:00:00Z',
          },
        ],
      });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      // Refs-only value — the (older) history timestamp is excluded.
      expect(result.preparedContext?.nonHistoryOldestTimestamp).toBe(
        new Date('2024-02-01T00:00:00Z').getTime()
      );
      // …while the combined legacy field still includes history.
      expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
        new Date('2023-06-01T00:00:00Z').getTime()
      );
    });

    it('nonHistoryOldestTimestamp: min over refs AND cross-channel when both exist', async () => {
      const { step: envStep } = envelopeStep({
        referencedMessages: [
          {
            referenceNumber: 1,
            content: 'ref',
            authorName: 'A',
            timestamp: '2024-03-01T00:00:00Z',
          },
        ],
        crossChannelHistory: [
          {
            channelEnvironment: {
              type: 'dm' as const,
              channel: { id: 'dm-1', name: 'DM', type: 'dm' },
            },
            messages: [
              {
                id: 'msg-cross',
                role: MessageRole.User,
                content: 'older cross-channel',
                createdAt: '2024-01-05T00:00:00Z',
                personaName: 'Alice',
                tokenCount: 5,
              },
            ],
          },
        ],
      });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(result.preparedContext?.nonHistoryOldestTimestamp).toBe(
        new Date('2024-01-05T00:00:00Z').getTime()
      );
    });

    it('nonHistoryOldestTimestamp: undefined when there are no refs and no cross-channel', async () => {
      const { step: envStep } = envelopeStep({
        history: [
          { role: MessageRole.User, content: 'only history', createdAt: '2024-01-01T00:00:00Z' },
        ],
      });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(result.preparedContext?.nonHistoryOldestTimestamp).toBeUndefined();
    });

    it('includes cross-channel message timestamps in oldestHistoryTimestamp', async () => {
      // The current-channel history is newer; the older cross-channel message
      // must win the oldest-timestamp calculation (the assembled crossChannelHistory
      // is folded into the timestamp set alongside current + referenced messages).
      const { step: envStep } = envelopeStep({
        history: [
          { role: MessageRole.User, content: 'Current', createdAt: '2024-01-15T12:00:00Z' },
        ],
        crossChannelHistory: [
          {
            channelEnvironment: {
              type: 'dm' as const,
              channel: { id: 'dm-1', name: 'DM', type: 'dm' },
            },
            messages: [
              {
                id: 'msg-cross-old',
                role: MessageRole.User,
                content: 'Older cross-channel message',
                createdAt: '2024-01-01T08:00:00Z',
                personaName: 'Alice',
                tokenCount: 5,
              },
            ],
          },
        ],
      });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
        new Date('2024-01-01T08:00:00Z').getTime()
      );
    });

    it('uses cross-channel timestamps for oldestHistoryTimestamp when there is no current history', async () => {
      // Cross-channel as the SOLE timestamp source — current-channel history empty.
      const { step: envStep } = envelopeStep({
        history: [],
        crossChannelHistory: [
          {
            channelEnvironment: {
              type: 'dm' as const,
              channel: { id: 'dm-1', name: 'DM', type: 'dm' },
            },
            messages: [
              {
                id: 'm-cross-only',
                role: MessageRole.User,
                content: 'Cross-channel only',
                createdAt: '2024-01-03T09:00:00Z',
                personaName: 'Bob',
                tokenCount: 4,
              },
            ],
          },
        ],
      });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
        new Date('2024-01-03T09:00:00Z').getTime()
      );
    });

    it('handles cross-channel messages with missing createdAt without throwing', async () => {
      // No valid timestamp anywhere — the cross-channel message omits createdAt and
      // there is no current history — so oldestHistoryTimestamp stays undefined and
      // the cross-channel passthrough still works.
      const { step: envStep } = envelopeStep({
        history: [],
        crossChannelHistory: [
          {
            channelEnvironment: {
              type: 'dm' as const,
              channel: { id: 'dm-1', name: 'DM', type: 'dm' },
            },
            messages: [
              {
                id: 'm-cross-no-ts',
                role: MessageRole.User,
                content: 'No timestamp',
                personaName: 'Bob',
                tokenCount: 4,
              },
            ],
          },
        ],
      });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(result.preparedContext?.oldestHistoryTimestamp).toBeUndefined();
      expect(result.preparedContext?.crossChannelHistory).toHaveLength(1);
    });

    it('handles an explicit empty referencedMessages array gracefully', async () => {
      // An explicit `[]` hits a different guard branch than the default `undefined`;
      // neither contributes timestamps nor throws.
      const { step: envStep } = envelopeStep({
        history: [{ role: MessageRole.User, content: 'Hi', createdAt: '2024-01-01T12:00:00Z' }],
        referencedMessages: [],
      });
      const job = envelopeJob();

      const result = await envStep.process({ job, startTime: Date.now(), config });

      expect(job.data.context.referencedMessages).toEqual([]);
      // Only the history timestamp contributes; the empty array adds nothing.
      expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
        new Date('2024-01-01T12:00:00Z').getTime()
      );
    });

    it('ships the history-scan participants unchanged (no mentioned-personas merge)', async () => {
      const scanned = [
        { personaId: 'user-1', personaName: 'Alice', isActive: false },
        { personaId: 'persona-asm', personaName: 'AsmPersona', isActive: true },
      ];
      mockExtractParticipants.mockReturnValue(scanned);
      const { step: envStep } = envelopeStep({});

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      // The participant list is exactly the history scan's output — there is no
      // second source appending mentioned personas.
      expect(result.preparedContext?.participants).toEqual(scanned);
    });

    it('should preserve raw conversation history', async () => {
      const history = [
        { role: MessageRole.User, content: 'Hello', tokenCount: 5 },
        { role: MessageRole.Assistant, content: 'Hi there', tokenCount: 10 },
      ];
      const { step: envStep } = envelopeStep({ history });

      const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

      expect(result.preparedContext?.rawConversationHistory).toEqual(
        history.map(h => ({ ...h, createdAt: undefined }))
      );
    });

    describe('referenced message timestamps in deduplication', () => {
      function refMsg(timestamp: string) {
        return {
          referenceNumber: 1,
          discordMessageId: 'ref-msg-1',
          discordUserId: 'user-123',
          authorUsername: 'alice',
          authorDisplayName: 'Alice',
          content: 'A referenced message',
          embeds: '',
          timestamp,
          locationContext: 'Server/Channel',
        };
      }

      it('should include referenced message timestamps in oldestHistoryTimestamp', async () => {
        const { step: envStep } = envelopeStep({
          history: [
            { role: MessageRole.User, content: 'Recent', createdAt: '2024-01-01T14:00:00Z' },
          ],
          // Referenced message older than the history.
          referencedMessages: [refMsg('2024-01-01T10:00:00Z')],
        });

        const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

        expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
          new Date('2024-01-01T10:00:00Z').getTime()
        );
      });

      it('should use history timestamp if older than referenced messages', async () => {
        const { step: envStep } = envelopeStep({
          history: [
            { role: MessageRole.User, content: 'Old', createdAt: '2024-01-01T08:00:00Z' },
            { role: MessageRole.Assistant, content: 'Reply', createdAt: '2024-01-01T08:05:00Z' },
          ],
          referencedMessages: [refMsg('2024-01-01T12:00:00Z')], // newer than history
        });

        const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

        expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
          new Date('2024-01-01T08:00:00Z').getTime()
        );
      });

      it('should handle referenced messages without timestamps', async () => {
        const { step: envStep } = envelopeStep({
          history: [
            { role: MessageRole.User, content: 'Message', createdAt: '2024-01-01T12:00:00Z' },
          ],
          referencedMessages: [refMsg('')], // empty timestamp
        });

        const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

        expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
          new Date('2024-01-01T12:00:00Z').getTime()
        );
      });

      it('should handle only referenced messages (no history)', async () => {
        const { step: envStep } = envelopeStep({
          history: [],
          referencedMessages: [refMsg('2024-01-01T15:00:00Z')],
        });

        const result = await envStep.process({ job: envelopeJob(), startTime: Date.now(), config });

        expect(result.preparedContext?.oldestHistoryTimestamp).toBe(
          new Date('2024-01-01T15:00:00Z').getTime()
        );
      });
    });
  });

  describe('race-window telemetry', () => {
    // A kind:'envelope' job that also carries a BullMQ `timestamp` — the telemetry
    // compares it against the newest assistant message in the assembled history.
    // History is sourced from the assembler (envelopeStep), not the job's context.
    function jobWithTimestamp(timestamp: number): Job<LLMGenerationJobData> {
      return {
        id: 'race-job',
        timestamp,
        data: envelopeJob().data,
      } as unknown as Job<LLMGenerationJobData>;
    }

    it('warns with clock-skew framing when deltaMs is negative', async () => {
      // Job timestamp BEFORE the persisted assistant-message timestamp — shouldn't
      // happen with colocated BullMQ + Postgres, but if it ever does, it's a
      // clock/data anomaly, NOT a race. Message must be distinct from the
      // race-signal message so triage doesn't conflate them.
      const jobTs = 1_700_000_000_000;
      const { step: envStep } = envelopeStep({
        history: [
          {
            role: MessageRole.Assistant,
            content: 'future-looking message',
            createdAt: new Date(jobTs + 1_000).toISOString(),
          },
        ],
      });

      await envStep.process({ job: jobWithTimestamp(jobTs), startTime: jobTs, config });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ suggestsClockSkew: true, deltaMs: -1_000 }),
        expect.stringContaining('Clock-skew signal')
      );
      // And does NOT fire the race-window warning (separate failure class)
      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Race-window signal')
      );
    });

    it('warns when job created within 500ms of newest assistant message persistence', async () => {
      const jobTs = 1_700_000_000_000;
      const { step: envStep } = envelopeStep({
        history: [
          {
            role: MessageRole.User,
            content: 'hi',
            createdAt: new Date(jobTs - 1000).toISOString(),
          },
          {
            role: MessageRole.Assistant,
            content: 'previous bot response',
            createdAt: new Date(jobTs - 200).toISOString(),
          },
        ],
      });

      await envStep.process({ job: jobWithTimestamp(jobTs), startTime: jobTs, config });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ suggestsRace: true, deltaMs: 200 }),
        expect.stringContaining('Race-window signal')
      );
    });

    it('emits info (not warn) when delta is comfortably positive', async () => {
      const jobTs = 1_700_000_000_000;
      const { step: envStep } = envelopeStep({
        history: [
          {
            role: MessageRole.Assistant,
            content: 'older bot response',
            createdAt: new Date(jobTs - 60_000).toISOString(),
          },
        ],
      });

      await envStep.process({ job: jobWithTimestamp(jobTs), startTime: jobTs, config });

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ suggestsRace: false, deltaMs: 60_000 }),
        expect.stringContaining('Race-window telemetry')
      );
      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Race-window signal')
      );
    });

    it('picks the newest assistant message when multiple are present', async () => {
      const jobTs = 1_700_000_000_000;
      const { step: envStep } = envelopeStep({
        history: [
          {
            role: MessageRole.Assistant,
            content: 'oldest',
            createdAt: new Date(jobTs - 10_000).toISOString(),
          },
          {
            role: MessageRole.Assistant,
            content: 'middle',
            createdAt: new Date(jobTs - 5_000).toISOString(),
          },
          {
            role: MessageRole.Assistant,
            content: 'newest',
            createdAt: new Date(jobTs - 100).toISOString(),
          },
        ],
      });

      await envStep.process({ job: jobWithTimestamp(jobTs), startTime: jobTs, config });

      // 100ms delta → race-suspect; uses newest, not oldest
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ deltaMs: 100 }),
        expect.stringContaining('Race-window signal')
      );
    });

    it('emits nothing when history has no assistant messages', async () => {
      const jobTs = 1_700_000_000_000;
      const { step: envStep } = envelopeStep({
        history: [
          {
            role: MessageRole.User,
            content: 'hi',
            createdAt: new Date(jobTs - 100).toISOString(),
          },
        ],
      });

      await envStep.process({ job: jobWithTimestamp(jobTs), startTime: jobTs, config });

      // Race-window messages never emit — no newest assistant to compare against
      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Race-window signal')
      );
      expect(mockLogger.info).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Race-window telemetry')
      );
    });

    it('emits nothing when assistant messages lack valid createdAt', async () => {
      const jobTs = 1_700_000_000_000;
      const { step: envStep } = envelopeStep({
        history: [
          { role: MessageRole.Assistant, content: 'no timestamp' },
          { role: MessageRole.Assistant, content: 'invalid ts', createdAt: 'not-a-date' },
        ],
      });

      await envStep.process({ job: jobWithTimestamp(jobTs), startTime: jobTs, config });

      expect(mockLogger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Race-window signal')
      );
      expect(mockLogger.info).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('Race-window telemetry')
      );
    });
  });
});

describe('reTranscribeExtendedContextVoice', () => {
  const attachment = {
    url: 'https://cdn/v.ogg',
    originalUrl: 'https://cdn/v.ogg',
    contentType: 'audio/ogg',
    isVoiceMessage: true,
  } as AttachmentMetadata;

  beforeEach(() => vi.clearAllMocks());

  it('returns the transcribed text on success', async () => {
    mockTranscribeAudio.mockResolvedValue({ text: 'a transcript' });
    expect(await reTranscribeExtendedContextVoice(attachment, { provider: 'mistral' })).toBe(
      'a transcript'
    );
  });

  it('defaults to the voice-engine dispatch when no STT was resolved', async () => {
    mockTranscribeAudio.mockResolvedValue({ text: 'voice-engine transcript' });
    await reTranscribeExtendedContextVoice(attachment, undefined);
    expect(mockTranscribeAudio).toHaveBeenCalledWith(attachment, { provider: 'voice-engine' });
  });

  it('returns null on empty text', async () => {
    mockTranscribeAudio.mockResolvedValue({ text: '' });
    expect(await reTranscribeExtendedContextVoice(attachment, undefined)).toBeNull();
  });

  it('returns null (graceful) when transcription throws', async () => {
    mockTranscribeAudio.mockRejectedValue(new Error('expired CDN url'));
    expect(await reTranscribeExtendedContextVoice(attachment, undefined)).toBeNull();
  });
});

describe('ContextStep roster blurbs', () => {
  const sibling = (id: string, name: string) => ({
    role: MessageRole.Assistant,
    content: 'hi',
    personalityId: id,
    personalityName: name,
  });

  /** A step whose assembler returns `history` and whose data source is `blurbs`. */
  function blurbStep(history: unknown[], getRosterBlurbsByIds = vi.fn()) {
    const assembleCore = vi.fn().mockResolvedValue(makeAssembled({ history }));
    const step = new ContextStep({ assembleCore } as never, { getRosterBlurbsByIds } as never);
    return { step, getRosterBlurbsByIds };
  }

  const run = async (step: ContextStep, job = envelopeJob()) =>
    (await step.process({ job, config } as unknown as GenerationContext)).preparedContext;

  beforeEach(() => {
    settingsState.rosterBlurbEnabled = false;
    mockExtractParticipants.mockReturnValue([]);
  });

  it('does not query at all while the feature switch is off', async () => {
    const { step, getRosterBlurbsByIds } = blurbStep([sibling('p-kai', 'Kai')]);

    const prepared = await run(step);

    expect(getRosterBlurbsByIds).not.toHaveBeenCalled();
    expect(prepared?.characterBlurbs).toBeUndefined();
  });

  it('fetches blurbs for exactly the sibling characters in the window', async () => {
    // The ids come from the real `extractCharacterParticipants` over the same
    // array the prompt builder will read, so the fetch cannot drift from the
    // roster. The responder's own lines resolve to role="assistant" and are
    // therefore never fetched.
    settingsState.rosterBlurbEnabled = true;
    const { step, getRosterBlurbsByIds } = blurbStep(
      [
        sibling('p-kai', 'Kai'),
        sibling(TEST_PERSONALITY.id, TEST_PERSONALITY.name),
        { role: MessageRole.User, content: 'hey', personaId: 'persona-1', personaName: 'Alice' },
      ],
      vi.fn().mockResolvedValue(new Map([['p-kai', 'Kai is an archivist.']]))
    );

    const prepared = await run(step);

    expect(getRosterBlurbsByIds).toHaveBeenCalledWith(['p-kai']);
    expect(prepared?.characterBlurbs).toEqual({ 'p-kai': 'Kai is an archivist.' });
  });

  it('skips the query when the window holds no sibling characters', async () => {
    settingsState.rosterBlurbEnabled = true;
    const { step, getRosterBlurbsByIds } = blurbStep([
      { role: MessageRole.User, content: 'hey', personaId: 'persona-1', personaName: 'Alice' },
    ]);

    expect((await run(step))?.characterBlurbs).toBeUndefined();
    expect(getRosterBlurbsByIds).not.toHaveBeenCalled();
  });

  it('leaves blurbs undefined when no sibling has a renderable one', async () => {
    // The un-generated state: the sweep has not reached these characters yet.
    // The turn renders name-only rather than waiting for generation.
    settingsState.rosterBlurbEnabled = true;
    const { step } = blurbStep([sibling('p-kai', 'Kai')], vi.fn().mockResolvedValue(new Map()));

    expect((await run(step))?.characterBlurbs).toBeUndefined();
  });

  it('degrades to name-only when the fetch throws, rather than failing the turn', async () => {
    settingsState.rosterBlurbEnabled = true;
    const { step } = blurbStep(
      [sibling('p-kai', 'Kai')],
      vi.fn().mockRejectedValue(new Error('db down'))
    );

    const prepared = await run(step);

    expect(prepared?.characterBlurbs).toBeUndefined();
    expect(prepared?.rawConversationHistory).toHaveLength(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ rosterSize: 1 }),
      expect.stringContaining('name-only')
    );
  });

  it('leaves blurbs undefined when no data source is wired', async () => {
    settingsState.rosterBlurbEnabled = true;
    const assembleCore = vi
      .fn()
      .mockResolvedValue(makeAssembled({ history: [sibling('p-kai', 'Kai')] }));

    const prepared = await run(new ContextStep({ assembleCore } as never));

    expect(prepared?.characterBlurbs).toBeUndefined();
  });
});

describe('ContextStep same-channel render', () => {
  /** A step whose assembler returns `history` and whose data source is
   *  `getUsableAssistantSummariesByTriggerIds`. */
  function sameChannelStep(history: unknown[], getUsableAssistantSummariesByTriggerIds = vi.fn()) {
    const assembleCore = vi.fn().mockResolvedValue(makeAssembled({ history }));
    const step = new ContextStep(
      { assembleCore } as never,
      {
        getUsableAssistantSummariesByTriggerIds,
      } as never
    );
    return { step, getUsableAssistantSummariesByTriggerIds };
  }

  const run = async (
    step: ContextStep,
    configOverrides: Record<string, unknown> | undefined,
    job = envelopeJob()
  ) =>
    (await step.process({ job, config, configOverrides } as unknown as GenerationContext))
      .preparedContext;

  beforeEach(() => {
    mockExtractParticipants.mockReturnValue([]);
  });

  it('fetches summaries and substitutes them when sameChannelRenderMode is summarized', async () => {
    // Two exchanges so verbatimExchanges: 1 (the smallest schema-valid value —
    // the Zod schema declares .min(1)) has a genuine older exchange (1) and a
    // genuinely protected tail exchange (2) to assert against.
    const history = [
      { role: MessageRole.User, content: 'hi', discordMessageId: ['u1'] },
      {
        role: MessageRole.Assistant,
        content: 'original reply',
        personalityId: TEST_PERSONALITY.id,
      },
      { role: MessageRole.User, content: 'and again', discordMessageId: ['u2'] },
      {
        role: MessageRole.Assistant,
        content: 'second reply',
        personalityId: TEST_PERSONALITY.id,
      },
    ];
    const { step, getUsableAssistantSummariesByTriggerIds } = sameChannelStep(
      history,
      vi.fn().mockResolvedValue(new Map([['u1', 'the stored summary']]))
    );

    const prepared = await run(step, {
      sameChannelRenderMode: 'summarized',
      sameChannelVerbatimExchanges: 1,
    });

    expect(getUsableAssistantSummariesByTriggerIds).toHaveBeenCalledWith(TEST_PERSONALITY.id, [
      'u1',
    ]);
    expect(prepared?.rawConversationHistory[1]?.content).toBe('the stored summary');
    expect(prepared?.rawConversationHistory[3]?.content).toBe('second reply');
  });

  it("looks up another character's older reply under that character's own id", async () => {
    const history = [
      { role: MessageRole.User, content: 'hi', discordMessageId: ['u1'] },
      {
        role: MessageRole.Assistant,
        content: 'sibling reply',
        personalityId: 'p-sibling',
      },
      // The responder's reply closes the older exchange; a sibling row alone
      // never does, since exchanges are delimited by responder turns.
      {
        role: MessageRole.Assistant,
        content: 'first reply',
        personalityId: TEST_PERSONALITY.id,
      },
      { role: MessageRole.User, content: 'and again', discordMessageId: ['u2'] },
      {
        role: MessageRole.Assistant,
        content: 'second reply',
        personalityId: TEST_PERSONALITY.id,
      },
    ];
    const getUsableAssistantSummariesByTriggerIds = vi.fn(async (personalityId: string) =>
      personalityId === 'p-sibling'
        ? new Map([['u1', 'the sibling summary']])
        : new Map([['u1', 'the wrong summary']])
    );
    const { step } = sameChannelStep(history, getUsableAssistantSummariesByTriggerIds);

    const prepared = await run(step, {
      sameChannelRenderMode: 'summarized',
      sameChannelVerbatimExchanges: 1,
    });

    expect(getUsableAssistantSummariesByTriggerIds).toHaveBeenCalledWith('p-sibling', ['u1']);
    expect(prepared?.rawConversationHistory[1]?.content).toBe('the sibling summary');
  });

  it('never calls the summary lookup when sameChannelRenderMode is explicitly "both"', async () => {
    const history = [
      { role: MessageRole.User, content: 'hi', discordMessageId: ['u1'] },
      {
        role: MessageRole.Assistant,
        content: 'original reply',
        personalityId: TEST_PERSONALITY.id,
      },
      { role: MessageRole.User, content: 'and again', discordMessageId: ['u2'] },
      {
        role: MessageRole.Assistant,
        content: 'second reply',
        personalityId: TEST_PERSONALITY.id,
      },
    ];
    const { step, getUsableAssistantSummariesByTriggerIds } = sameChannelStep(history);

    const prepared = await run(step, {
      sameChannelRenderMode: 'both',
      sameChannelVerbatimExchanges: 1,
    });

    expect(getUsableAssistantSummariesByTriggerIds).not.toHaveBeenCalled();
    expect(prepared?.rawConversationHistory[1]?.content).toBe('original reply');
    expect(prepared?.rawConversationHistory[3]?.content).toBe('second reply');
  });

  it('defaults to summarized (HARDCODED_CONFIG_DEFAULTS) when sameChannelRenderMode is absent', async () => {
    const history = [
      { role: MessageRole.User, content: 'hi', discordMessageId: ['u1'] },
      {
        role: MessageRole.Assistant,
        content: 'original reply',
        personalityId: TEST_PERSONALITY.id,
      },
      { role: MessageRole.User, content: 'and again', discordMessageId: ['u2'] },
      {
        role: MessageRole.Assistant,
        content: 'second reply',
        personalityId: TEST_PERSONALITY.id,
      },
    ];
    const { step, getUsableAssistantSummariesByTriggerIds } = sameChannelStep(
      history,
      vi.fn().mockResolvedValue(new Map([['u1', 'stored summary']]))
    );

    const prepared = await run(step, {
      sameChannelVerbatimExchanges: 1,
    });

    expect(getUsableAssistantSummariesByTriggerIds).toHaveBeenCalledWith(TEST_PERSONALITY.id, [
      'u1',
    ]);
    expect(prepared?.rawConversationHistory[1]?.content).toBe('stored summary');
    expect(prepared?.rawConversationHistory[3]?.content).toBe('second reply');
  });

  it('renders verbatim when no data source is wired, even with sameChannelRenderMode summarized', async () => {
    const history = [
      { role: MessageRole.User, content: 'hi', discordMessageId: ['u1'] },
      {
        role: MessageRole.Assistant,
        content: 'original reply',
        personalityId: TEST_PERSONALITY.id,
      },
      { role: MessageRole.User, content: 'and again', discordMessageId: ['u2'] },
      {
        role: MessageRole.Assistant,
        content: 'second reply',
        personalityId: TEST_PERSONALITY.id,
      },
    ];
    const assembleCore = vi.fn().mockResolvedValue(makeAssembled({ history }));

    const prepared = await run(new ContextStep({ assembleCore } as never), {
      sameChannelRenderMode: 'summarized',
      sameChannelVerbatimExchanges: 1,
    });

    expect(prepared?.rawConversationHistory).toHaveLength(4);
    expect(prepared?.rawConversationHistory[1]?.content).toBe('original reply');
    expect(prepared?.rawConversationHistory[3]?.content).toBe('second reply');
    // The guard must SKIP the render, not reach it and fall soft: reaching it
    // with no data source would throw inside fetchSummaries and log this warn.
    expect(mockLogger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('Same-channel summary lookup failed')
    );
  });

  it('renders user-only without a data source — the mode never fetches', async () => {
    // 'user-only' resolves entirely from the entries in hand, so the
    // no-data-source guard must not disable it the way it disables
    // 'summarized'.
    const history = [
      { role: MessageRole.User, content: 'hi', discordMessageId: ['u1'] },
      {
        role: MessageRole.Assistant,
        content: 'original reply',
        personalityId: TEST_PERSONALITY.id,
      },
      { role: MessageRole.User, content: 'and again', discordMessageId: ['u2'] },
      {
        role: MessageRole.Assistant,
        content: 'second reply',
        personalityId: TEST_PERSONALITY.id,
      },
    ];
    const assembleCore = vi.fn().mockResolvedValue(makeAssembled({ history }));

    const prepared = await run(new ContextStep({ assembleCore } as never), {
      sameChannelRenderMode: 'user-only',
      sameChannelVerbatimExchanges: 1,
    });

    expect(prepared?.rawConversationHistory).toHaveLength(3);
    expect(prepared?.rawConversationHistory.map(entry => entry.content)).toEqual([
      'hi',
      'and again',
      'second reply',
    ]);
    expect(mockLogger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('Same-channel summary lookup failed')
    );
  });

  it('user-only drops older responder turns and never calls the summary lookup', async () => {
    const history = [
      { role: MessageRole.User, content: 'hi', discordMessageId: ['u1'] },
      {
        role: MessageRole.Assistant,
        content: 'original reply',
        personalityId: TEST_PERSONALITY.id,
      },
      { role: MessageRole.User, content: 'and again', discordMessageId: ['u2'] },
      {
        role: MessageRole.Assistant,
        content: 'second reply',
        personalityId: TEST_PERSONALITY.id,
      },
    ];
    const { step, getUsableAssistantSummariesByTriggerIds } = sameChannelStep(history);

    const prepared = await run(step, {
      sameChannelRenderMode: 'user-only',
      sameChannelVerbatimExchanges: 1,
    });

    expect(getUsableAssistantSummariesByTriggerIds).not.toHaveBeenCalled();
    expect(prepared?.rawConversationHistory).toHaveLength(3);
    expect(prepared?.rawConversationHistory.map(entry => entry.content)).toEqual([
      'hi',
      'and again',
      'second reply',
    ]);
  });
});

describe('ContextStep recent-days digest', () => {
  /** A step whose assembler returns `assembledOverrides` and whose data
   *  source is `getRecentDaysDigest`. */
  function digestStep(
    assembledOverrides: Record<string, unknown> = {},
    getRecentDaysDigest = vi.fn()
  ) {
    const assembleCore = vi.fn().mockResolvedValue(makeAssembled(assembledOverrides));
    const step = new ContextStep({ assembleCore } as never, { getRecentDaysDigest } as never);
    return { step, getRecentDaysDigest };
  }

  // A turn that may use the past, so the digest gate is open for these cases.
  const run = async (
    step: ContextStep,
    job = envelopeJob({ turnMode: { usesPast: true, leavesTrace: true, knowsYou: true } })
  ) => (await step.process({ job, config } as unknown as GenerationContext)).preparedContext;

  beforeEach(() => {
    vi.clearAllMocks();
    settingsState.rosterBlurbEnabled = false;
    settingsState.recentDaysDigestEnabled = false;
    settingsState.recentDaysDigestForEveryone = false;
    settingsState.recentDaysDigestPersonalities = [];
    settingsState.characterMemorySwitches = {};
    mockExtractParticipants.mockReturnValue([]);
  });

  it('does not query when the feature switch is off', async () => {
    settingsState.recentDaysDigestPersonalities = [TEST_PERSONALITY.slug];
    const { step, getRecentDaysDigest } = digestStep(
      {},
      vi.fn().mockResolvedValue({ text: 'digest', generatedAt: new Date(), sourceEpoch: null })
    );

    const prepared = await run(step);

    expect(getRecentDaysDigest).not.toHaveBeenCalled();
    expect(prepared?.recentDaysDigest).toBeUndefined();
  });

  it('does not query when the slug is not in the allowlist', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.recentDaysDigestPersonalities = ['someone-else'];
    const { step, getRecentDaysDigest } = digestStep(
      {},
      vi.fn().mockResolvedValue({ text: 'digest', generatedAt: new Date(), sourceEpoch: null })
    );

    const prepared = await run(step);

    expect(getRecentDaysDigest).not.toHaveBeenCalled();
    expect(prepared?.recentDaysDigest).toBeUndefined();
  });
  it('queries for an explicit recap "on" by character id with the slug unlisted', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.characterMemorySwitches = { [TEST_PERSONALITY.id]: { recap: 'on' } };
    const { step, getRecentDaysDigest } = digestStep(
      { activePersonaId: 'persona-asm' },
      vi.fn().mockResolvedValue({ text: 'digest', generatedAt: new Date(), sourceEpoch: null })
    );

    await run(step);

    expect(getRecentDaysDigest).toHaveBeenCalledWith('persona-asm', TEST_PERSONALITY.id);
  });

  it('does not query for an explicit recap "off" even with the slug listed', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.recentDaysDigestPersonalities = [TEST_PERSONALITY.slug];
    settingsState.characterMemorySwitches = { [TEST_PERSONALITY.id]: { recap: 'off' } };
    const { step, getRecentDaysDigest } = digestStep(
      {},
      vi.fn().mockResolvedValue({ text: 'digest', generatedAt: new Date(), sourceEpoch: null })
    );

    await run(step);

    expect(getRecentDaysDigest).not.toHaveBeenCalled();
  });

  it('queries with the everyone switch on, an empty list and no per-character choice', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.recentDaysDigestForEveryone = true;
    const { step, getRecentDaysDigest } = digestStep(
      { activePersonaId: 'persona-asm' },
      vi.fn().mockResolvedValue({ text: 'digest', generatedAt: new Date(), sourceEpoch: null })
    );

    await run(step);

    expect(getRecentDaysDigest).toHaveBeenCalledWith('persona-asm', TEST_PERSONALITY.id);
  });

  it('does not query with the everyone switch on while the master switch is off', async () => {
    settingsState.recentDaysDigestForEveryone = true;
    const { step, getRecentDaysDigest } = digestStep(
      { activePersonaId: 'persona-asm' },
      vi.fn().mockResolvedValue({ text: 'digest', generatedAt: new Date(), sourceEpoch: null })
    );

    await run(step);

    expect(getRecentDaysDigest).not.toHaveBeenCalled();
  });

  it('does not query with the everyone switch on for an explicit recap "off"', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.recentDaysDigestForEveryone = true;
    settingsState.characterMemorySwitches = { [TEST_PERSONALITY.id]: { recap: 'off' } };
    const { step, getRecentDaysDigest } = digestStep(
      { activePersonaId: 'persona-asm' },
      vi.fn().mockResolvedValue({ text: 'digest', generatedAt: new Date(), sourceEpoch: null })
    );

    await run(step);

    expect(getRecentDaysDigest).not.toHaveBeenCalled();
  });

  it('does not query for an incognito summon (no active persona)', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.recentDaysDigestPersonalities = [TEST_PERSONALITY.slug];
    const { step, getRecentDaysDigest } = digestStep(
      { activePersonaId: null },
      vi.fn().mockResolvedValue({ text: 'digest', generatedAt: new Date(), sourceEpoch: null })
    );

    const prepared = await run(step);

    expect(getRecentDaysDigest).not.toHaveBeenCalled();
    expect(prepared?.recentDaysDigest).toBeUndefined();
  });

  it('degrades to undefined when the fetch rejects, rather than failing the turn', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.recentDaysDigestPersonalities = [TEST_PERSONALITY.slug];
    const { step } = digestStep({}, vi.fn().mockRejectedValue(new Error('db down')));

    const prepared = await run(step);

    expect(prepared?.recentDaysDigest).toBeUndefined();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ personalityId: TEST_PERSONALITY.id }),
      expect.stringContaining('Recent-days digest')
    );
  });

  it('carries the render-gated text onto preparedContext on the happy path', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.recentDaysDigestPersonalities = [TEST_PERSONALITY.slug];
    const now = new Date();
    const { step, getRecentDaysDigest } = digestStep(
      { activePersonaId: 'persona-asm' },
      vi
        .fn()
        .mockResolvedValue({ text: 'RECENT DAYS SENTINEL', generatedAt: now, sourceEpoch: null })
    );

    const prepared = await run(step);

    expect(getRecentDaysDigest).toHaveBeenCalledWith('persona-asm', TEST_PERSONALITY.id);
    expect(prepared?.recentDaysDigest).toBe('RECENT DAYS SENTINEL');
  });

  it('does not query when no data source is wired', async () => {
    settingsState.recentDaysDigestEnabled = true;
    settingsState.recentDaysDigestPersonalities = [TEST_PERSONALITY.slug];
    const assembleCore = vi.fn().mockResolvedValue(makeAssembled({}));

    const prepared = await run(new ContextStep({ assembleCore } as never));

    expect(prepared?.recentDaysDigest).toBeUndefined();
  });

  describe('emoji legend hydration', () => {
    const EMOJI_A = '123456789012345678';
    const EMOJI_B = '133456789012345679';
    const EMOJI_C = '143456789012345670';
    const EMOJI_D = '153456789012345671';
    const EMOJI_E = '163456789012345672';

    const mockResolver = { resolveApiKey: vi.fn() } as never;

    // `name` is the CURRENT shortcode the hydration overlay carries (the
    // window ref's name), not the describe-time name a stored row would hold.
    const legendRow = (snowflake: string, description: string, name: string) => ({
      snowflake,
      kind: 'emoji',
      name,
      description,
      model: 'paid-model',
      tier: 2,
      createdAt: new Date(0),
    });

    /** A ContextStep wired for emoji describes, over an assembler returning `overrides`. */
    function emojiStep(overrides: Record<string, unknown> = {}) {
      const assembleCore = vi.fn().mockResolvedValue(makeAssembled(overrides));
      const step = new ContextStep({ assembleCore } as never, undefined, mockResolver);
      const job = createMockJob({});
      const runLocal = async () =>
        (await step.process({ job, config } as unknown as GenerationContext)).preparedContext;
      return { runLocal };
    }

    beforeEach(() => {
      vi.useFakeTimers();
      settingsState.emojiVisionEnabled = true;
      mockEmojiAssetStore.getManyBySnowflakes.mockReset();
      mockEmojiHasCachedFailure.mockReset();
      mockEmojiHasCachedFailure.mockResolvedValue(false);
      mockEmojiDescribeWithFallback.mockReset();
      mockEmojiDescribeWithFallback.mockResolvedValue({ description: 'cap', attribution: null });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Flush the fire-and-forget describe batch. */
    const flush = () => vi.runAllTimersAsync();

    it('a warm ref renders its durable row and fires NO describe', async () => {
      mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([
        legendRow(EMOJI_A, 'A spray bottle held up', 'StoredOldName'),
      ]);
      const { runLocal } = emojiStep({
        history: [
          {
            role: 'user',
            content: `nice <:BlobCat:${EMOJI_A}>`,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      });

      const prepared = await runLocal();
      await flush();

      expect(prepared?.emojiLegendRows).toEqual([
        legendRow(EMOJI_A, 'A spray bottle held up', 'BlobCat'),
      ]);
      expect(mockEmojiDescribeWithFallback).not.toHaveBeenCalled();
    });

    it('an undescribed ref fires exactly ONE background describe on the emoji CDN seam', async () => {
      mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([]);
      const { runLocal } = emojiStep({
        history: [
          {
            role: 'user',
            content: `look <a:Sprays:${EMOJI_A}>`,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      });

      const prepared = await runLocal();
      await flush();

      expect(prepared?.emojiLegendRows).toEqual([]);
      expect(mockEmojiDescribeWithFallback).toHaveBeenCalledTimes(1);
      const [attachment, , authOptions, describeOptions] =
        mockEmojiDescribeWithFallback.mock.calls[0];
      expect(attachment).toMatchObject({
        id: EMOJI_A,
        url: `https://cdn.discordapp.com/emojis/${EMOJI_A}.gif`,
        isEmoji: true,
      });
      expect(authOptions).toMatchObject({ userId: undefined, isGuestMode: true });
      expect(Object.hasOwn(describeOptions, 'userApiKey')).toBe(false);
    });

    it('a static ref constructs the .png URL', async () => {
      mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([]);
      const { runLocal } = emojiStep({
        history: [
          { role: 'user', content: `look <:Blob:${EMOJI_A}>`, createdAt: '2026-01-01T00:00:00Z' },
        ],
      });

      await runLocal();
      await flush();

      expect(mockEmojiDescribeWithFallback.mock.calls[0]?.[0]).toMatchObject({
        url: `https://cdn.discordapp.com/emojis/${EMOJI_A}.png`,
      });
    });

    it('scans newest-first: the current turn, then history newest→oldest', async () => {
      mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([]);
      const { runLocal } = emojiStep({
        history: [
          { role: 'user', content: `old <:Oldest:${EMOJI_D}>`, createdAt: '2026-01-01T00:00:00Z' },
          { role: 'user', content: `new <:Newest:${EMOJI_C}>`, createdAt: '2026-01-02T00:00:00Z' },
        ],
        // applyAssembledContext writes the ASSEMBLED messageContent over
        // job.data.message — the current-turn text the prompt renders is this.
        messageContent: `live <:Current:${EMOJI_B}>`,
      });

      await runLocal();
      await flush();

      const describedIds = mockEmojiDescribeWithFallback.mock.calls.map(
        call => (call[0] as { id: string }).id
      );
      expect(describedIds).toEqual([EMOJI_B, EMOJI_C, EMOJI_D]);
    });

    it('caps the cold-start batch at 3 describes for 5 undescribed refs', async () => {
      mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([]);
      const { runLocal } = emojiStep({
        history: [
          {
            role: 'user',
            content: `<:One:${EMOJI_A}><:Two:${EMOJI_B}><:Three:${EMOJI_C}><:Four:${EMOJI_D}><:Five:${EMOJI_E}>`,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      });

      await runLocal();
      await flush();

      expect(mockEmojiDescribeWithFallback).toHaveBeenCalledTimes(3);
      const describedIds = mockEmojiDescribeWithFallback.mock.calls.map(
        call => (call[0] as { id: string }).id
      );
      expect(describedIds).toEqual([EMOJI_A, EMOJI_B, EMOJI_C]);
    });

    it('kill switch off: zero describes, the legend still renders existing rows', async () => {
      settingsState.emojiVisionEnabled = false;
      mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([
        legendRow(EMOJI_A, 'kept caption', 'StoredOldName'),
      ]);
      const { runLocal } = emojiStep({
        history: [
          {
            role: 'user',
            content: `<:Blob:${EMOJI_A}> <:Ghost:${EMOJI_B}>`,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      });

      const prepared = await runLocal();
      await flush();

      expect(mockEmojiDescribeWithFallback).not.toHaveBeenCalled();
      expect(prepared?.emojiLegendRows).toEqual([legendRow(EMOJI_A, 'kept caption', 'Blob')]);
    });

    it('a rejecting store read degrades to no legend and the turn proceeds', async () => {
      mockEmojiAssetStore.getManyBySnowflakes.mockRejectedValue(new Error('database hiccup'));
      const { runLocal } = emojiStep({
        history: [
          { role: 'user', content: `<:Blob:${EMOJI_A}>`, createdAt: '2026-01-01T00:00:00Z' },
        ],
      });

      const prepared = await runLocal();
      await flush();

      expect(prepared?.emojiLegendRows).toEqual([]);
      expect(mockEmojiDescribeWithFallback).not.toHaveBeenCalled();
    });

    it('no refs in the window: no store read and no describes', async () => {
      const { runLocal } = emojiStep({
        history: [{ role: 'user', content: 'plain text', createdAt: '2026-01-01T00:00:00Z' }],
      });

      const prepared = await runLocal();
      await flush();

      expect(mockEmojiAssetStore.getManyBySnowflakes).not.toHaveBeenCalled();
      expect(mockEmojiDescribeWithFallback).not.toHaveBeenCalled();
      expect(prepared?.emojiLegendRows).toEqual([]);
    });
  });
});
