/**
 * Component Test: who pays when the operator rerolls another user's reply
 *
 * Runs the real chain: `AIJobProcessor` (both preprocessing jobs, the whole
 * generation pipeline and the usage record), the real `ConversationalRAGService`,
 * provider routing, quota fallback, cascade, STT and persona resolvers, over
 * PGlite.
 *
 * Faked, and nothing else:
 * - the key resolver (stored keys), recording every id it is asked about
 * - the model client (`createChatModel`), recording the keys it is handed
 * - `redis.js` (in-process doubles), recording ids given to quotas and doom caches
 * - the memory store, recording whose persona it is searched for
 * - `fetch`, attachment downloads and who the bot owner is
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import type { PGlite } from '@electric-sql/pglite';
import type { Job } from 'bullmq';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { JobStatus, JobType, REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  type AnyJobData,
  type AudioTranscriptionJobData,
  type ImageDescriptionJobData,
  type LLMGenerationJobData,
} from '@tzurot/common-types/types/jobs';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  generatePersonalityUuid,
  generatePersonaUuid,
  generateSystemPromptUuid,
  generateUserUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { ConfigCascadeResolver } from '@tzurot/config-resolver';
import type { ApiKeyResolver } from '../services/ApiKeyResolver.js';
import type { PgvectorMemoryAdapter } from '../services/PgvectorMemoryAdapter.js';
import { AIJobProcessor } from './AIJobProcessor.js';

const AUTHOR = '900000000000000101';
const PAYER = '900000000000000202';
const AUTHOR_INTERNAL_ID = generateUserUuid(AUTHOR);
const PAYER_INTERNAL_ID = generateUserUuid(PAYER);
const AUTHOR_PERSONA_ID = generatePersonaUuid('author', AUTHOR_INTERNAL_ID);
const PAYER_PERSONA_ID = generatePersonaUuid('payer', PAYER_INTERNAL_ID);
const PERSONALITY_ID = generatePersonalityUuid('reroll-payer');
const CHANNEL_ID = '123456789012345671';
const MAIN_MODEL = 'anthropic/claude-sonnet-4';
const FREE_MODEL = 'vendor/free-text-model:free';
const SYSTEM_KEY = 'system-openrouter-key';
const TRANSCRIPT = 'spoken words';
const REPLY = 'A regenerated reply.';

/** Everything one scenario run records. Reset by `runReroll`. */
const recorded = vi.hoisted(() => ({
  botOwnerId: '',
  failMainModelOnce: false,
  freeTierQuotaIds: [] as string[],
  visionQuotaIds: [] as string[],
  zaiAdmissionIds: [] as string[],
  doomCacheKeyIds: [] as string[],
  jobResults: new Map<string, unknown>(),
  modelCalls: [] as { model: string; apiKey: string | undefined }[],
  requests: [] as { host: string; authorization: string | null }[],
  logs: [] as unknown[][],
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  const makeLogger = (): Record<string, unknown> => ({
    debug: vi.fn(),
    info: vi.fn(),
    trace: vi.fn(),
    warn: (...args: unknown[]) => recorded.logs.push(args),
    error: (...args: unknown[]) => recorded.logs.push(args),
    child: () => makeLogger(),
  });
  return { ...actual, createLogger: makeLogger };
});

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: (discordId: string) => discordId === recorded.botOwnerId,
  };
});

vi.mock('../redis.js', () => {
  const recordKeyId = (options: { cacheKeyId: string }): void => {
    recorded.doomCacheKeyIds.push(options.cacheKeyId);
  };
  return {
    redisService: {
      publishJobResult: async () => undefined,
      storeJobResult: async (key: string, result: unknown) => {
        recorded.jobResults.set(key, result);
      },
      getJobResult: async (key: string) => recorded.jobResults.get(key) ?? null,
      markMessageProcessing: async () => true,
      releaseMessageLock: async () => undefined,
    },
    voiceTranscriptCache: { get: async () => null, store: async () => undefined },
    voiceEngineSttQuota: {
      tryConsume: async () => ({ allowed: true, count: 1, limit: 30 }),
    },
    visionDescriptionCache: {
      get: async () => null,
      getCanonical: async () => null,
      getFailure: async () => null,
      isInflight: async () => false,
      tryAcquireInflight: async () => true,
      releaseInflight: async () => undefined,
      store: async () => undefined,
      storeFailure: async () => undefined,
    },
    creditExhaustionCache: {
      isCreditExhausted: async (options: { cacheKeyId: string }) => {
        recordKeyId(options);
        return { exhausted: false };
      },
      markCreditExhausted: async (options: { cacheKeyId: string }) => recordKeyId(options),
      clearCreditExhausted: async () => undefined,
    },
    keyInvalidCache: {
      isKeyInvalid: async (options: { cacheKeyId: string }) => {
        recordKeyId(options);
        return { invalid: false };
      },
      markKeyInvalid: async (options: { cacheKeyId: string }) => recordKeyId(options),
      clearKeyInvalid: async () => undefined,
    },
    rateLimitCache: {
      isRateLimited: async (options: { cacheKeyId: string }) => {
        recordKeyId(options);
        return { rateLimited: false };
      },
      markRateLimited: async (options: { cacheKeyId: string }) => recordKeyId(options),
    },
    visionFallbackQuota: {
      tryConsume: async (userId: string) => {
        recorded.visionQuotaIds.push(userId);
        return true;
      },
    },
    freeTierRequestQuota: {
      tryConsume: async (userId: string) => {
        recorded.freeTierQuotaIds.push(userId);
        return { allowed: true, reason: 'ok' };
      },
    },
    zaiFreeTierAdmission: {
      admit: async (userId: string) => {
        recorded.zaiAdmissionIds.push(userId);
        return { admitted: false, reason: 'user-quota' };
      },
      systemKey: () => 'system-zai-key',
      isEnabled: () => true,
    },
    zaiFreeTierFailureReactor: async () => undefined,
    checkModelVisionSupport: async () => false,
    checkModelReasoningSupport: async () => false,
    checkModelContextLength: async () => null,
    checkModelListedInCatalog: async () => null,
  };
});

vi.mock('../utils/imageToDataUrl.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/imageToDataUrl.js')>(
    '../utils/imageToDataUrl.js'
  );
  return {
    ...actual,
    // Audio attachments come through here too, and keep their own type.
    downloadImageToDataUrl: async (_url: string, options?: { contentType?: string }) => ({
      dataUrl: `data:${options?.contentType ?? 'image/png'};base64,eA==`,
      bytes: 1,
    }),
  };
});

vi.mock('../services/ModelFactory.js', async () => {
  const actual = await vi.importActual<typeof import('../services/ModelFactory.js')>(
    '../services/ModelFactory.js'
  );
  return {
    ...actual,
    createChatModel: (config: { modelName?: string; apiKey?: string }) => {
      const modelName = config.modelName ?? 'unnamed';
      return {
        modelName,
        model: {
          generate: async () => {
            recorded.modelCalls.push({ model: modelName, apiKey: config.apiKey });
            if (recorded.failMainModelOnce && modelName === MAIN_MODEL) {
              recorded.failMainModelOnce = false;
              throw Object.assign(new Error('402 Insufficient credits. Add more credits.'), {
                status: 402,
              });
            }
            const message = new AIMessage({
              content: REPLY,
              response_metadata: { finish_reason: 'stop' },
              usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            });
            return { generations: [[{ text: REPLY, message }]] };
          },
        },
      };
    },
  };
});

const IMAGE = {
  id: 'image-1',
  url: 'https://cdn.discordapp.com/attachments/1/2/picture.png',
  originalUrl: 'https://cdn.discordapp.com/attachments/1/2/picture.png',
  contentType: 'image/png',
  name: 'picture.png',
  size: 10,
};
const AUDIO = {
  id: 'audio-1',
  url: 'https://cdn.discordapp.com/attachments/1/3/voice-message.mp3',
  originalUrl: 'https://cdn.discordapp.com/attachments/1/3/voice-message.mp3',
  contentType: 'audio/mpeg',
  name: 'voice-message.mp3',
  size: 10,
  duration: 1,
  isVoiceMessage: true,
};
const EXTENDED_IMAGE = {
  id: 'extended-1',
  url: 'https://cdn.discordapp.com/attachments/1/4/forwarded.png',
  contentType: 'image/png',
};

const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : input);
  recorded.requests.push({
    host: url.hostname,
    authorization: new Headers(init?.headers).get('authorization'),
  });
  if (url.hostname === 'api.mistral.ai') {
    return Response.json({ text: TRANSCRIPT });
  }
  if (url.pathname.endsWith('.mp3') || url.href.startsWith('data:audio/')) {
    return new Response(new Uint8Array(16), { headers: { 'content-type': 'audio/mpeg' } });
  }
  return new Response('unrouted', { status: 599 });
};

type KeyedProvider = 'openrouter' | 'mistral';
type StoredKeys = Partial<Record<string, KeyedProvider[]>>;

const keyFor = (discordId: string, provider: string): string => `key-${discordId}-${provider}`;

/** Stored-key double: records each user id a key (or key setting) is asked for. */
function createRecordingKeyResolver(stored: StoredKeys): {
  resolver: ApiKeyResolver;
  askedIds: () => string[];
} {
  const asked = new Set<string>();
  const lookup = (userId: string | undefined, provider: string): string | null => {
    if (userId === undefined) {
      return null;
    }
    asked.add(userId);
    return stored[userId]?.includes(provider as KeyedProvider) === true
      ? keyFor(userId, provider)
      : null;
  };
  const resolver = {
    resolveApiKey: async (userId: string | undefined, provider = 'openrouter') => {
      const own = lookup(userId, provider);
      if (own !== null) {
        return { apiKey: own, source: 'user', provider, userId, isGuestMode: false };
      }
      if (provider !== 'openrouter') {
        throw new Error('No API key available');
      }
      return { apiKey: SYSTEM_KEY, source: 'system', provider, userId, isGuestMode: true };
    },
    tryResolveUserKey: async (userId: string | undefined, provider: string) =>
      lookup(userId, provider),
    resolveSystemOpenRouterKey: async () => SYSTEM_KEY,
    resolveUserOpenRouterKey: async (userId: string) => lookup(userId, 'openrouter') ?? undefined,
    resolveProviderRoutingOptOut: async (userId: string) => {
      asked.add(userId);
      return false;
    },
  };
  return { resolver: resolver as unknown as ApiKeyResolver, askedIds: () => [...asked] };
}

interface Scenario {
  payer: string;
  storedKeys: StoredKeys;
  /** The first call to the main model fails because the account has no credit. */
  mainModelOutOfCredit?: boolean;
  botOwnerId?: string;
  /** Attachments go through the preprocessing jobs; otherwise the main job handles them. */
  withChildJobs: boolean;
}

interface Run {
  result: LLMGenerationResult;
  askedIds: string[];
  cascadeIds: string[];
  sttPreferenceIds: string[];
  personaIdsSearched: string[];
  usageUserIds: string[];
  authorNotifyOptedInAt: Date | null;
  payerNotifyOptedInAt: Date | null;
  freeTierQuotaIds: string[];
  visionQuotaIds: string[];
  zaiAdmissionIds: string[];
  doomCacheKeyIds: string[];
  modelCalls: { model: string; apiKey: string | undefined }[];
  mistralAuthorizations: (string | null)[];
  childResultKeys: string[];
  /** `job_results.user_id` of the row the generation job stored. */
  storedResultUserId: string | null | undefined;
}

const unique = (values: string[]): string[] => [...new Set(values)];

describe('operator reroll of another user: who pays', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let runCount = 0;

  const personality: LoadedPersonality = {
    id: PERSONALITY_ID,
    name: 'RerollPayer',
    displayName: 'Reroll Payer',
    slug: 'reroll-payer',
    ownerId: AUTHOR_INTERNAL_ID,
    systemPrompt: 'You are a test character.',
    model: MAIN_MODEL,
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 500,
    contextWindowTokens: 32000,
    characterInfo: 'A test character',
    personalityTraits: 'Helpful',
    voiceEnabled: false,
  };

  beforeAll(async () => {
    vi.stubGlobal('fetch', fakeFetch);
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    await seedUserWithPersona(prisma, {
      userId: AUTHOR_INTERNAL_ID,
      personaId: AUTHOR_PERSONA_ID,
      discordId: AUTHOR,
      username: 'author',
      personaName: 'author',
    });
    await seedUserWithPersona(prisma, {
      userId: PAYER_INTERNAL_ID,
      personaId: PAYER_PERSONA_ID,
      discordId: PAYER,
      username: 'payer',
      personaName: 'payer',
    });
    const systemPrompt = await prisma.systemPrompt.create({
      data: {
        id: generateSystemPromptUuid('reroll-payer'),
        name: 'reroll-payer',
        content: 'You are a test character.',
      },
    });
    await prisma.personality.create({
      data: {
        id: PERSONALITY_ID,
        name: 'RerollPayer',
        slug: 'reroll-payer',
        displayName: 'Reroll Payer',
        systemPromptId: systemPrompt.id,
        ownerId: AUTHOR_INTERNAL_ID,
        characterInfo: 'A test character',
        personalityTraits: 'Helpful',
      },
    });
    const freeDefault = await prisma.llmConfig.create({
      data: {
        id: '00000000-0000-4000-8000-0000000000f1',
        name: 'Free default',
        ownerId: PAYER_INTERNAL_ID,
        isGlobal: true,
        model: FREE_MODEL,
        provider: 'openrouter',
      },
    });
    await prisma.adminSettings.create({
      data: { id: ADMIN_SETTINGS_SINGLETON_ID, freeDefaultLlmConfigId: freeDefault.id },
    });
  }, 30000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  async function runReroll(scenario: Scenario): Promise<Run> {
    runCount += 1;
    const requestId = `reroll-payer-${runCount}`;
    Object.assign(recorded, {
      botOwnerId: scenario.botOwnerId ?? '',
      failMainModelOnce: scenario.mainModelOutOfCredit === true,
      freeTierQuotaIds: [],
      visionQuotaIds: [],
      zaiAdmissionIds: [],
      doomCacheKeyIds: [],
      modelCalls: [],
      requests: [],
      logs: [],
    });
    recorded.jobResults.clear();
    await prisma.usageLog.deleteMany({});
    // The author chose Mistral for speech-to-text; the payer chose nothing.
    await prisma.user.update({
      where: { discordId: AUTHOR },
      data: { defaultSttProviderId: 'mistral', notifyOptedInAt: null },
    });
    await prisma.user.update({ where: { discordId: PAYER }, data: { notifyOptedInAt: null } });

    const { resolver, askedIds } = createRecordingKeyResolver(scenario.storedKeys);
    const cascadeResolver = new ConfigCascadeResolver(prisma, { enableCleanup: false });
    const resolveOverrides = vi.spyOn(cascadeResolver, 'resolveOverrides');
    const sttPreferenceReads = vi.spyOn(prisma.user, 'findFirst');
    const personaIdsSearched: string[] = [];
    const search = async (_query: string, options: { personaId: string }): Promise<never[]> => {
      personaIdsSearched.push(options.personaId);
      return [];
    };
    const memoryManager = {
      queryMemories: search,
      queryMemoriesWithChannelScoping: search,
      stampRetrievedMemories: () => undefined,
      getEmbeddingService: () => undefined,
      getArchiveSummaryTrigger: () => undefined,
      addMemory: async () => [],
    } as unknown as PgvectorMemoryAdapter;

    const processor = new AIJobProcessor({
      prisma,
      memoryManager,
      apiKeyResolver: resolver,
      cascadeResolver,
    });
    const process = async (id: string, data: AnyJobData): Promise<unknown> =>
      processor.processJob({ id, timestamp: Date.now(), data } as Job<AnyJobData>);

    const responseDestination = { type: 'discord' as const, channelId: CHANNEL_ID };
    const childContext = {
      userId: AUTHOR,
      channelId: CHANNEL_ID,
      payerUserId: scenario.payer,
    };
    const audioJobId = `${requestId}-audio`;
    const imageJobId = `${requestId}-image`;
    const resultKey = (jobId: string): string =>
      `${REDIS_KEY_PREFIXES.JOB_RESULT}${AUTHOR}:${jobId}`;

    if (scenario.withChildJobs) {
      await process(audioJobId, {
        requestId: audioJobId,
        jobType: JobType.AudioTranscription,
        attachment: AUDIO,
        context: childContext,
        responseDestination,
      } satisfies AudioTranscriptionJobData);
      await process(imageJobId, {
        requestId: imageJobId,
        parentRequestId: requestId,
        jobType: JobType.ImageDescription,
        attachments: [IMAGE],
        personality,
        context: childContext,
        responseDestination,
      } satisfies ImageDescriptionJobData);
    }
    const childResultKeys = [...recorded.jobResults.keys()];

    const result = (await process(requestId, {
      requestId,
      jobType: JobType.LLMGeneration,
      personality,
      message: 'Hello there',
      context: {
        kind: 'envelope',
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        userId: AUTHOR,
        channelId: CHANNEL_ID,
        attachments: [AUDIO, IMAGE],
        rawAssemblyInputs: {
          rawMessageContent: 'Hello there',
          rawExtendedContextImageAttachments: [EXTENDED_IMAGE],
        },
        reroll: {
          rowId: `00000000-0000-4000-8000-${String(runCount).padStart(12, '0')}`,
          attemptId: requestId,
          payerUserId: scenario.payer,
        },
      },
      responseDestination,
      dependencies: scenario.withChildJobs
        ? [
            {
              jobId: audioJobId,
              type: JobType.AudioTranscription,
              status: JobStatus.Completed,
              resultKey: resultKey(audioJobId),
            },
            {
              jobId: imageJobId,
              type: JobType.ImageDescription,
              status: JobStatus.Completed,
              resultKey: resultKey(imageJobId),
            },
          ]
        : undefined,
    } as LLMGenerationJobData)) as LLMGenerationResult;

    const sttPreferenceIds = sttPreferenceReads.mock.calls
      .filter(([args]) => JSON.stringify(args?.select ?? {}).includes('defaultSttProviderId'))
      .map(([args]) => String(args?.where?.discordId));
    sttPreferenceReads.mockRestore();
    const [author, payer] = await Promise.all(
      [AUTHOR, PAYER].map(discordId => prisma.user.findUniqueOrThrow({ where: { discordId } }))
    );

    return {
      result,
      askedIds: askedIds(),
      cascadeIds: unique(resolveOverrides.mock.calls.map(call => String(call[0]))),
      sttPreferenceIds: unique(sttPreferenceIds),
      personaIdsSearched: unique(personaIdsSearched),
      usageUserIds: (await prisma.usageLog.findMany({ take: 10 })).map(row => row.userId),
      authorNotifyOptedInAt: author.notifyOptedInAt,
      payerNotifyOptedInAt: payer.notifyOptedInAt,
      freeTierQuotaIds: unique(recorded.freeTierQuotaIds),
      visionQuotaIds: unique(recorded.visionQuotaIds),
      zaiAdmissionIds: unique(recorded.zaiAdmissionIds),
      doomCacheKeyIds: unique(recorded.doomCacheKeyIds),
      modelCalls: recorded.modelCalls,
      mistralAuthorizations: recorded.requests
        .filter(request => request.host === 'api.mistral.ai')
        .map(request => request.authorization),
      childResultKeys,
      storedResultUserId: (await prisma.jobResult.findUnique({ where: { jobId: requestId } }))
        ?.userId,
    };
  }

  const authorDoomKeys = (run: Run): string[] =>
    run.doomCacheKeyIds.filter(id => id.includes(AUTHOR));
  const authorModelKeys = (run: Run): (string | undefined)[] =>
    run.modelCalls.map(call => call.apiKey).filter(key => key?.includes(AUTHOR) === true);

  describe('the payer has their own keys and the first model is out of credit', () => {
    let run: Run;
    beforeAll(async () => {
      run = await runReroll({
        payer: PAYER,
        storedKeys: { [AUTHOR]: ['openrouter', 'mistral'], [PAYER]: ['openrouter', 'mistral'] },
        mainModelOutOfCredit: true,
        withChildJobs: true,
      });
    }, 30000);

    it('regenerates the reply on the fallback model', () => {
      expect(
        { error: run.result.error, logs: run.result.success ? [] : recorded.logs },
        'the run itself must succeed for the other cases to mean anything'
      ).toEqual({ error: undefined, logs: [] });
      expect(run.result.content).toBe(REPLY);
      const textModels = run.modelCalls.map(call => call.model);
      expect(textModels).toContain(MAIN_MODEL);
      expect(textModels).toContain(FREE_MODEL);
    });

    it('asks for keys only on behalf of the payer', () => {
      expect(run.askedIds).toEqual([PAYER]);
    });

    it('hands no author key to a model', () => {
      expect(authorModelKeys(run)).toEqual([]);
      expect(run.modelCalls.map(call => call.apiKey)).toContain(keyFor(PAYER, 'openrouter'));
    });

    it('transcribes with the payer key on the provider the author chose', () => {
      expect(run.mistralAuthorizations).toEqual([`Bearer ${keyFor(PAYER, 'mistral')}`]);
    });

    it('meters the free fallback against the payer', () => {
      expect(run.freeTierQuotaIds).toEqual([PAYER]);
    });

    it('records key failures under the payer', () => {
      expect(authorDoomKeys(run)).toEqual([]);
      expect(run.doomCacheKeyIds.some(id => id.includes(PAYER))).toBe(true);
    });

    it('stores the reply under the author, not the payer', () => {
      expect(run.storedResultUserId).toBe(AUTHOR_INTERNAL_ID);
    });

    it('writes the usage row for the payer', () => {
      expect(run.usageUserIds).toEqual([PAYER_INTERNAL_ID]);
    });

    it('does not count as deliberate use by either user', () => {
      expect([run.authorNotifyOptedInAt, run.payerNotifyOptedInAt]).toEqual([null, null]);
    });

    it('reads settings, STT preference and memories as the author', () => {
      expect(run.cascadeIds).toEqual([AUTHOR]);
      expect(run.sttPreferenceIds).toEqual([AUTHOR]);
      expect(run.personaIdsSearched).toEqual([AUTHOR_PERSONA_ID]);
    });

    it('stores child results under the author', () => {
      expect(run.childResultKeys).toHaveLength(2);
      expect(run.childResultKeys.every(key => key.startsWith(`${AUTHOR}:`))).toBe(true);
    });
  });

  describe('the payer has no keys', () => {
    let run: Run;
    beforeAll(async () => {
      run = await runReroll({
        payer: PAYER,
        storedKeys: { [AUTHOR]: ['openrouter', 'mistral'] },
        withChildJobs: true,
      });
    }, 30000);

    it('falls to the system key instead of the author key', () => {
      expect(run.result.error).toBeUndefined();
      expect(run.askedIds).toEqual([PAYER]);
      expect(unique(run.modelCalls.map(call => String(call.apiKey)))).toEqual([SYSTEM_KEY]);
    });

    it('charges every free-tier meter to the payer', () => {
      expect(run.freeTierQuotaIds).toEqual([PAYER]);
      expect(run.zaiAdmissionIds).toEqual([PAYER]);
    });
  });

  describe('the payer is the bot owner', () => {
    it.each([
      {
        meter: 'free tier',
        storedKeys: { [PAYER]: ['mistral'] } satisfies StoredKeys,
        mainModelOutOfCredit: false,
      },
      {
        meter: 'free fallback',
        storedKeys: { [PAYER]: ['openrouter', 'mistral'] } satisfies StoredKeys,
        mainModelOutOfCredit: true,
      },
    ])(
      'is exempt from the $meter meter',
      async ({ storedKeys, mainModelOutOfCredit }) => {
        const run = await runReroll({
          payer: PAYER,
          storedKeys,
          mainModelOutOfCredit,
          botOwnerId: PAYER,
          withChildJobs: true,
        });
        expect(run.result.error).toBeUndefined();
        expect(run.modelCalls.map(call => call.model)).toContain(FREE_MODEL);
        expect(run.freeTierQuotaIds).toEqual([]);
      },
      30000
    );
  });

  describe('the main job handles the attachments itself', () => {
    it('resolves inline vision and transcription for the payer', async () => {
      const run = await runReroll({
        payer: PAYER,
        storedKeys: { [AUTHOR]: ['openrouter', 'mistral'], [PAYER]: ['openrouter', 'mistral'] },
        withChildJobs: false,
      });
      expect(run.result.error).toBeUndefined();
      expect(run.askedIds).toEqual([PAYER]);
      expect(authorModelKeys(run)).toEqual([]);
      expect(run.mistralAuthorizations).toEqual([`Bearer ${keyFor(PAYER, 'mistral')}`]);
    }, 30000);
  });

  describe('the author rerolls their own reply', () => {
    it('still pays with their own keys and records their own use', async () => {
      const run = await runReroll({
        payer: AUTHOR,
        storedKeys: { [AUTHOR]: ['openrouter', 'mistral'], [PAYER]: ['openrouter', 'mistral'] },
        mainModelOutOfCredit: true,
        withChildJobs: true,
      });
      expect(run.result.error).toBeUndefined();
      expect(run.askedIds).toEqual([AUTHOR]);
      expect(run.freeTierQuotaIds).toEqual([AUTHOR]);
      expect(run.usageUserIds).toEqual([AUTHOR_INTERNAL_ID]);
      expect(run.authorNotifyOptedInAt).not.toBeNull();
      expect(run.payerNotifyOptedInAt).toBeNull();
    }, 30000);
  });
});
