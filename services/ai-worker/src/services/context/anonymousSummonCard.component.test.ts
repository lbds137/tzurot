/**
 * Component test: an anonymous summon hands no later turn the summoner's persona card.
 *
 * Real stages over REAL PGLite: `buildContextStep(prisma)` → `ContextStep.process` →
 * `MemoryRetriever.getAllParticipantPersonas` over the prepared participants. Only
 * the database is real-and-seeded; nothing internal is mocked and no model is called.
 *
 * Two people: A (the summoner, non-UTC timezone, distinctive persona) and B (the
 * speaker of the later normal turn). B is the active speaker, so B always gets a
 * card; A's card is what each case asserts on.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Job } from 'bullmq';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { JobType } from '@tzurot/common-types/constants/queue';
import { type Prisma, PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LLMGenerationJobData } from '@tzurot/common-types/types/jobs';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { rawAssemblyInputsSchema } from '@tzurot/common-types/types/schemas/rawEnvelope';
import {
  generateUserUuid,
  generatePersonaUuid,
  generatePersonalityUuid,
  generateSystemPromptUuid,
  generateConversationHistoryUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { getOrCreatePersonaResolver } from '@tzurot/identity';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { buildContextStep } from '../../jobs/handlers/pipeline/contextStepFactory.js';
import { MemoryRetriever } from '../MemoryRetriever.js';

const A_DISCORD_ID = '210000000000000001';
const B_DISCORD_ID = '210000000000000002';
const GUILD_ID = 'anon-card-guild';
const A_NAME = 'Anon Summoner';
const B_NAME = 'Anon Speaker';
const A_CONTENT = 'SUMMONER-PERSONA-CARD-CONTENT';
const B_CONTENT = 'SPEAKER-PERSONA-CARD-CONTENT';
const SUMMON_KIND_MARKS = {
  incognito: true,
  incognitoKind: 'summon',
  turnMode: { usesPast: false, leavesTrace: false, knowsYou: false },
};
const ORDINARY_MARKS = {
  turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
};

describe('anonymous summon: no persona card for the summoner', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let personalityId: string;
  let personality: LoadedPersonality;
  let userA: string;
  let personaA: string;
  let userB: string;
  let personaB: string;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    userA = generateUserUuid(A_DISCORD_ID);
    personaA = generatePersonaUuid('anon-summoner', userA);
    await seedUserWithPersona(prisma, {
      userId: userA,
      personaId: personaA,
      discordId: A_DISCORD_ID,
      username: 'anon-summoner',
      personaName: A_NAME,
      personaContent: A_CONTENT,
    });
    // A non-UTC zone so a read of the summoner's zone is observable (UTC is the default).
    await prisma.user.update({ where: { id: userA }, data: { timezone: 'America/New_York' } });

    userB = generateUserUuid(B_DISCORD_ID);
    personaB = generatePersonaUuid('anon-speaker', userB);
    await seedUserWithPersona(prisma, {
      userId: userB,
      personaId: personaB,
      discordId: B_DISCORD_ID,
      username: 'anon-speaker',
      personaName: B_NAME,
      personaContent: B_CONTENT,
    });

    const systemPrompt = await prisma.systemPrompt.create({
      data: {
        id: generateSystemPromptUuid('anon-summon-prompt'),
        name: 'anon-summon-prompt',
        content: 'You are a test assistant.',
      },
    });
    personalityId = generatePersonalityUuid('anon-summon');
    await prisma.personality.create({
      data: {
        id: personalityId,
        name: 'AnonSummonBot',
        slug: 'anon-summon',
        displayName: 'Anon Summon Bot',
        systemPromptId: systemPrompt.id,
        ownerId: userA,
        characterInfo: 'A test bot',
        personalityTraits: 'Helpful and deterministic',
      },
    });
    personality = { id: personalityId, name: 'AnonSummonBot' } as LoadedPersonality;
  }, 60000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 60000);

  /** Seed one history row. Each case uses its own channel so cases stay self-contained. */
  async function seedRow(
    channelId: string,
    personaId: string,
    content: string,
    createdAt: Date,
    discordMessageId: string,
    messageMetadata: Prisma.InputJsonObject
  ): Promise<void> {
    await prisma.conversationHistory.create({
      data: {
        id: generateConversationHistoryUuid(channelId, personalityId, personaId, createdAt),
        channelId,
        guildId: GUILD_ID,
        personalityId,
        personaId,
        role: MessageRole.User,
        content,
        discordMessageId: [discordMessageId],
        createdAt,
        messageMetadata,
      },
    });
  }

  /** B's ordinary earlier turn, so B is in the window before the trigger. */
  async function seedSpeakerTurn(channelId: string): Promise<void> {
    await seedRow(
      channelId,
      personaB,
      'speaker earlier turn',
      new Date('2026-06-01T10:01:00Z'),
      `${channelId}-b-1`,
      ORDINARY_MARKS
    );
  }

  /** Run the real ContextStep for B's normal trigger in `channelId`, then the real roster. */
  async function runBTurn(
    channelId: string,
    liveMessages: unknown[] = [],
    extra: Record<string, unknown> = {}
  ) {
    const step = buildContextStep(prisma);
    const job = {
      id: `job-${channelId}`,
      timestamp: 1,
      data: {
        requestId: `req-${channelId}`,
        jobType: JobType.LLMGeneration,
        personality,
        message: 'hello from B',
        context: {
          kind: 'envelope',
          userId: B_DISCORD_ID,
          userName: B_NAME,
          channelId,
          serverId: GUILD_ID,
          triggerMessageId: `${channelId}-trigger`,
          rawAssemblyInputs: rawAssemblyInputsSchema.parse({
            rawMessageContent: 'hello from B',
            ...(liveMessages.length > 0 ? { rawExtendedContextMessages: liveMessages } : {}),
          }),
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
          ...extra,
        },
        responseDestination: { type: 'discord', channelId },
      },
    } as unknown as Job<LLMGenerationJobData>;
    const result = await step.process({
      job,
      config: { effectivePersonality: personality, configSource: 'personality' },
      configOverrides: { crossChannelHistoryEnabled: true },
    } as never);
    const prepared = result.preparedContext;
    if (prepared === undefined) {
      throw new Error('ContextStep produced no preparedContext');
    }
    const retriever = new MemoryRetriever(prisma, undefined, getOrCreatePersonaResolver(prisma));
    const roster = await retriever.getAllParticipantPersonas(
      { participants: prepared.participants } as never,
      personalityId
    );
    return { prepared, roster, job };
  }

  // a. Stored summon row in the window; B speaks. A has no roster card, the history keeps A's name.
  it('a: a stored summon row in the window gives the summoner no roster card', async () => {
    const channel = 'anon-a-channel';
    await seedRow(
      channel,
      personaA,
      'anonymous summon text',
      new Date('2026-06-01T10:00:00Z'),
      `${channel}-a-summon`,
      SUMMON_KIND_MARKS
    );
    await seedSpeakerTurn(channel);
    const { prepared, roster } = await runBTurn(channel);

    expect(roster.has(personaA)).toBe(false);
    expect(roster.has(personaB)).toBe(true);
    const entry = prepared.rawConversationHistory.find(e => e.content === 'anonymous summon text');
    expect(entry?.personaName).toBe(A_NAME);
  });

  // b. Positive control for a: the same row, ordinary, gives A a card.
  it('b: an ordinary row in the window gives the summoner a roster card', async () => {
    const channel = 'anon-b-channel';
    await seedRow(
      channel,
      personaA,
      'ordinary text',
      new Date('2026-06-01T10:00:00Z'),
      `${channel}-a-1`,
      ORDINARY_MARKS
    );
    await seedSpeakerTurn(channel);
    const { roster } = await runBTurn(channel);

    expect(roster.has(personaA)).toBe(true);
    expect(roster.has(personaB)).toBe(true);
  });

  // c. Mixed: one summon row and one ordinary row for A in the window gives A a card.
  it('c: a summon row plus an ordinary row of the same person still gives a card', async () => {
    const channel = 'anon-c-channel';
    await seedRow(
      channel,
      personaA,
      'anonymous summon text',
      new Date('2026-06-01T10:00:00Z'),
      `${channel}-a-summon`,
      SUMMON_KIND_MARKS
    );
    await seedRow(
      channel,
      personaA,
      'ordinary text',
      new Date('2026-06-01T10:02:00Z'),
      `${channel}-a-1`,
      ORDINARY_MARKS
    );
    await seedSpeakerTurn(channel);
    const { roster } = await runBTurn(channel);

    expect(roster.has(personaA)).toBe(true);
  });

  // d. Live copy whose stored row is outside the window: no card, and the identity is restored.
  // The summon row is stored under ANOTHER channel id, so the channel window does not return
  // it; the live copy's discord message id still finds it through the identity lookup.
  it('d: a live copy of a summon whose row is outside the window gives no card', async () => {
    const channel = 'anon-d-channel';
    const elsewhere = 'anon-d-elsewhere';
    const summonMsgId = `${channel}-a-summon-live`;
    await seedRow(
      elsewhere,
      personaA,
      'anonymous summon text',
      new Date('2026-06-01T10:00:00Z'),
      summonMsgId,
      SUMMON_KIND_MARKS
    );
    await seedSpeakerTurn(channel);
    const liveCopy = {
      role: MessageRole.User,
      content: 'anonymous summon text',
      createdAt: '2026-06-01T10:00:00.000Z',
      personaId: '',
      discordMessageId: [summonMsgId],
    };
    const { prepared, roster } = await runBTurn(channel, [liveCopy]);

    expect(roster.has(personaA)).toBe(false);
    const entry = prepared.rawConversationHistory.find(e => e.content === 'anonymous summon text');
    expect(entry?.personaId).toBe(personaA);
    expect(entry?.personaName).toBe(A_NAME);
  });

  // e. Positive control for d: the same live copy, but its stored row is ordinary.
  it('e: a live copy of an ordinary row outside the window gives a card', async () => {
    const channel = 'anon-e-channel';
    const elsewhere = 'anon-e-elsewhere';
    const ordinaryMsgId = `${channel}-a-ordinary-live`;
    await seedRow(
      elsewhere,
      personaA,
      'ordinary text',
      new Date('2026-06-01T10:00:00Z'),
      ordinaryMsgId,
      ORDINARY_MARKS
    );
    await seedSpeakerTurn(channel);
    const liveCopy = {
      role: MessageRole.User,
      content: 'ordinary text',
      createdAt: '2026-06-01T10:00:00.000Z',
      personaId: '',
      discordMessageId: [ordinaryMsgId],
    };
    const { roster } = await runBTurn(channel, [liveCopy]);

    expect(roster.has(personaA)).toBe(true);
  });

  // f. The summon turn itself: A sent it incognito, its own echo is in the DB and as a live copy.
  it('f: the summon turn itself gets the default clock and no card for the summoner', async () => {
    const channel = 'anon-f-channel';
    const summonMsgId = `${channel}-a-own-echo`;
    await seedRow(
      channel,
      personaA,
      'anonymous summon text',
      new Date('2026-06-01T10:00:00Z'),
      summonMsgId,
      SUMMON_KIND_MARKS
    );
    const liveCopy = {
      role: MessageRole.User,
      content: 'anonymous summon text',
      createdAt: '2026-06-01T10:00:00.000Z',
      personaId: '',
      discordMessageId: [summonMsgId],
    };
    const step = buildContextStep(prisma);
    const job = {
      id: `job-${channel}`,
      timestamp: 1,
      data: {
        requestId: `req-${channel}`,
        jobType: JobType.LLMGeneration,
        personality,
        message: 'anonymous summon text',
        context: {
          kind: 'envelope',
          userId: A_DISCORD_ID,
          userName: A_NAME,
          channelId: channel,
          serverId: GUILD_ID,
          incognito: true,
          triggerMessageId: summonMsgId,
          rawAssemblyInputs: rawAssemblyInputsSchema.parse({
            rawMessageContent: 'anonymous summon text',
            rawExtendedContextMessages: [liveCopy],
          }),
          turnMode: { usesPast: false, leavesTrace: false, knowsYou: false },
        },
        responseDestination: { type: 'discord', channelId: channel },
      },
    } as unknown as Job<LLMGenerationJobData>;
    const result = await step.process({
      job,
      config: { effectivePersonality: personality, configSource: 'personality' },
      configOverrides: { crossChannelHistoryEnabled: true },
    } as never);
    const prepared = result.preparedContext;
    if (prepared === undefined) {
      throw new Error('ContextStep produced no preparedContext');
    }
    const retriever = new MemoryRetriever(prisma, undefined, getOrCreatePersonaResolver(prisma));
    const roster = await retriever.getAllParticipantPersonas(
      { participants: prepared.participants } as never,
      personalityId
    );

    expect(roster.has(personaA)).toBe(false);
    expect(job.data.context.userTimezone).toBe('UTC');
  });
});
