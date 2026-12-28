/**
 * Component test: a person seen only in live copies gets identity fields in the roster.
 *
 * Real stages over REAL PGLite: `buildContextStep(prisma)` → `ContextStep.process` →
 * `MemoryRetriever.getAllParticipantPersonas` (with the job's `serverId` and assembled
 * `participantGuildInfo`) → `formatParticipantsContext`. Only the database is real and
 * seeded; nothing internal is mocked and no model is called.
 *
 * Person X has an account, a bio, pronouns, a non-UTC timezone, a stored guild-info
 * row and live guild info. Each case says whether X took part in the window, and the
 * roster element for X is asserted against that.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Job } from 'bullmq';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { JobType } from '@tzurot/common-types/constants/queue';
import { type Prisma, PrismaClient } from '@tzurot/common-types/services/prisma';
import { recordGuildMemberInfos } from '@tzurot/common-types/services/guildMemberInfoStore';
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
import { formatParticipantsContext } from '../prompt/ParticipantFormatter.js';

const B_DISCORD_ID = '220000000000000002';
const X_DISCORD_ID = '220000000000000001';
const GUILD_ID = 'live-only-guild';
const B_NAME = 'Live Speaker';
const X_NAME = 'Live Person';
const X_CONTENT = 'LIVE-BIO-CONTENT';
const X_PRONOUNS = 'she/her';
const X_TIMEZONE = 'America/New_York';
const STORED_ROLE = 'StoredRole';
const LIVE_ROLE = 'LiveRole';

const ORDINARY_MARKS = {
  turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
};
const SUMMON_MARKS = {
  incognito: true,
  incognitoKind: 'summon',
  turnMode: { usesPast: false, leavesTrace: false, knowsYou: false },
};

describe('live-only people in the roster', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let personalityId: string;
  let otherPersonalityId: string;
  let personality: LoadedPersonality;
  let userB: string;
  let personaB: string;
  let userX: string;
  let personaX: string;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    userB = generateUserUuid(B_DISCORD_ID);
    personaB = generatePersonaUuid('live-speaker', userB);
    await seedUserWithPersona(prisma, {
      userId: userB,
      personaId: personaB,
      discordId: B_DISCORD_ID,
      username: 'live-speaker',
      personaName: B_NAME,
      personaContent: 'SPEAKER-BIO',
    });

    userX = generateUserUuid(X_DISCORD_ID);
    personaX = generatePersonaUuid('live-person', userX);
    await seedUserWithPersona(prisma, {
      userId: userX,
      personaId: personaX,
      discordId: X_DISCORD_ID,
      username: 'live-person',
      personaName: X_NAME,
      personaContent: X_CONTENT,
    });
    await prisma.persona.update({ where: { id: personaX }, data: { pronouns: X_PRONOUNS } });
    await prisma.user.update({ where: { id: userX }, data: { timezone: X_TIMEZONE } });
    await recordGuildMemberInfos(prisma, GUILD_ID, [
      { userId: userX, info: { roles: [STORED_ROLE], joinedAt: '2024-01-01T00:00:00.000Z' } },
    ]);

    const systemPrompt = await prisma.systemPrompt.create({
      data: {
        id: generateSystemPromptUuid('live-only-prompt'),
        name: 'live-only-prompt',
        content: 'You are a test assistant.',
      },
    });
    personalityId = generatePersonalityUuid('live-only');
    otherPersonalityId = generatePersonalityUuid('live-only-other');
    for (const [id, slug] of [
      [personalityId, 'live-only'],
      [otherPersonalityId, 'live-only-other'],
    ] as const) {
      await prisma.personality.create({
        data: {
          id,
          name: slug,
          slug,
          displayName: slug,
          systemPromptId: systemPrompt.id,
          ownerId: userB,
          characterInfo: 'A test bot',
          personalityTraits: 'Helpful and deterministic',
        },
      });
    }
    personality = { id: personalityId, name: 'live-only' } as LoadedPersonality;
  }, 60000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 60000);

  async function seedRow(
    channelId: string,
    forPersonalityId: string,
    personaId: string,
    content: string,
    createdAt: Date,
    discordMessageId: string,
    messageMetadata: Prisma.InputJsonObject
  ): Promise<void> {
    await prisma.conversationHistory.create({
      data: {
        id: generateConversationHistoryUuid(channelId, forPersonalityId, personaId, createdAt),
        channelId,
        guildId: GUILD_ID,
        personalityId: forPersonalityId,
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
  async function seedSpeakerTurn(channelId: string, at: Date): Promise<void> {
    await seedRow(
      channelId,
      personalityId,
      personaB,
      'speaker earlier turn',
      at,
      `${channelId}-b-1`,
      ORDINARY_MARKS
    );
  }

  /** One live copy of X's message, the way the envelope carries it. */
  function liveFromX(channelId: string, discordMessageId: string) {
    return {
      id: discordMessageId,
      role: MessageRole.User,
      content: `live words from X in ${channelId}`,
      createdAt: '2026-06-01T10:02:00.000Z',
      personaId: `discord:${X_DISCORD_ID}`,
      personaName: X_NAME,
      discordMessageId: [discordMessageId],
    };
  }

  /** Run the real ContextStep for B's trigger, then the real roster, then the real formatter. */
  async function runBTurn(
    channelId: string,
    liveMessages: unknown[],
    configOverrides: Record<string, unknown> = { crossChannelHistoryEnabled: true }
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
            rawExtendedContextMessages: liveMessages,
            rawExtendedContextUsers: [
              { discordId: X_DISCORD_ID, username: 'live-person', displayName: X_NAME },
            ],
            rawParticipantGuildInfo: {
              [`discord:${X_DISCORD_ID}`]: {
                roles: [LIVE_ROLE],
                joinedAt: '2024-02-02T00:00:00.000Z',
              },
            },
          }),
          turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        },
        responseDestination: { type: 'discord', channelId },
      },
    } as unknown as Job<LLMGenerationJobData>;
    const result = await step.process({
      job,
      config: { effectivePersonality: personality, configSource: 'personality' },
      configOverrides,
    } as never);
    const prepared = result.preparedContext;
    if (prepared === undefined) {
      throw new Error('ContextStep produced no preparedContext');
    }
    const jobContext = job.data.context as { participantGuildInfo?: unknown };
    const retriever = new MemoryRetriever(prisma, undefined, getOrCreatePersonaResolver(prisma));
    const roster = await retriever.getAllParticipantPersonas(
      {
        participants: prepared.participants,
        serverId: GUILD_ID,
        participantGuildInfo: jobContext.participantGuildInfo,
      } as never,
      personalityId
    );
    const rendered = formatParticipantsContext(roster, personality.name);
    const element = rendered.match(
      new RegExp(`<participant id="${personaX}"[\\s\\S]*?</participant>`)
    );
    // The formatter breaks child elements across lines; compare the element's text, not its layout.
    return { prepared, roster, element: (element?.[0] ?? '').replace(/\n\s*/g, '') };
  }

  // a. Only live copies of X, nothing stored: identity fields only.
  it('a: a person seen only in live copies is roster-identity only', async () => {
    const channel = 'live-only-a';
    const { roster, element } = await runBTurn(channel, [liveFromX(channel, 'live-a-1')]);

    expect(roster.get(personaX)?.nearbyOnly).toBe(true);
    expect(element).toBe(
      `<participant id="${personaX}"><name>${X_NAME}</name><pronouns>${X_PRONOUNS}</pronouns></participant>`
    );
    expect(element).not.toContain(X_CONTENT);
    expect(element).not.toContain(X_TIMEZONE);
    expect(element).not.toContain(STORED_ROLE);
    expect(element).not.toContain(LIVE_ROLE);
    expect(element).not.toContain('joined=');
  });

  // b. A stored ordinary row for X in the window: everything is there.
  it('b: a stored turn in the window gives the full roster entry', async () => {
    const channel = 'live-only-b';
    await seedRow(
      channel,
      personalityId,
      personaX,
      'x stored text',
      new Date('2026-06-01T10:00:00Z'),
      `${channel}-x-1`,
      ORDINARY_MARKS
    );
    await seedSpeakerTurn(channel, new Date('2026-06-01T10:01:00Z'));
    const { roster, element } = await runBTurn(channel, [liveFromX(channel, 'live-b-1')]);

    expect(roster.get(personaX)?.nearbyOnly).toBeUndefined();
    expect(element).toContain(X_CONTENT);
    expect(element).toContain(`<timezone>${X_TIMEZONE}</timezone>`);
    // This turn's live guild info wins over the stored fallback, so the live role shows.
    expect(element).toContain(LIVE_ROLE);
  });

  // c. The only stored row for X is an anonymous summon: identity only, as in a.
  it('c: a stored anonymous summon row plus a live copy is identity only', async () => {
    const channel = 'live-only-c';
    await seedRow(
      channel,
      personalityId,
      personaX,
      'x summon text',
      new Date('2026-06-01T10:00:00Z'),
      `${channel}-x-summon`,
      SUMMON_MARKS
    );
    await seedSpeakerTurn(channel, new Date('2026-06-01T10:01:00Z'));
    const { roster, element } = await runBTurn(channel, [liveFromX(channel, 'live-c-1')]);

    expect(roster.get(personaX)?.nearbyOnly).toBe(true);
    expect(element).toBe(
      `<participant id="${personaX}"><name>${X_NAME}</name><pronouns>${X_PRONOUNS}</pronouns></participant>`
    );
    expect(element).not.toContain(X_CONTENT);
    expect(element).not.toContain(X_TIMEZONE);
  });

  // d. A stored turn to a DIFFERENT character in the channel: the full entry, as in b.
  it('d: a stored turn to another character in the channel gives the full entry', async () => {
    const channel = 'live-only-d';
    await seedRow(
      channel,
      otherPersonalityId,
      personaX,
      'x other character text',
      new Date('2026-06-01T10:00:00Z'),
      `${channel}-x-other`,
      ORDINARY_MARKS
    );
    await seedSpeakerTurn(channel, new Date('2026-06-01T10:01:00Z'));
    const { roster, element } = await runBTurn(channel, [liveFromX(channel, 'live-d-1')]);

    expect(roster.get(personaX)?.nearbyOnly).toBeUndefined();
    expect(element).toContain(X_CONTENT);
    expect(element).toContain(`<timezone>${X_TIMEZONE}</timezone>`);
  });

  // e. The live copy HAS a stored row that the window leaves out: the full entry, as in b.
  it('e: a live copy whose stored row is outside the window still gives the full entry', async () => {
    const channel = 'live-only-e';
    const liveId = `${channel}-x-stored`;
    await seedRow(
      channel,
      personalityId,
      personaX,
      'x outside window text',
      new Date('2026-06-01T09:00:00Z'),
      liveId,
      ORDINARY_MARKS
    );
    // Newer rows for B fill a one-message window, so X's stored row falls outside it.
    await seedSpeakerTurn(channel, new Date('2026-06-01T10:01:00Z'));
    await seedRow(
      channel,
      personalityId,
      personaB,
      'speaker newest',
      new Date('2026-06-01T10:03:00Z'),
      `${channel}-b-2`,
      ORDINARY_MARKS
    );
    const { prepared, roster, element } = await runBTurn(channel, [liveFromX(channel, liveId)], {
      crossChannelHistoryEnabled: true,
      maxMessages: 1,
    });

    // The stored row is not in the window: the entry below is from the live copy alone.
    expect(prepared.rawConversationHistory.some(e => e.content === 'x outside window text')).toBe(
      false
    );
    expect(
      prepared.rawConversationHistory.some(e => e.content === `live words from X in ${channel}`)
    ).toBe(true);
    expect(roster.get(personaX)?.nearbyOnly).toBeUndefined();
    expect(element).toContain(X_CONTENT);
    expect(element).toContain(`<timezone>${X_TIMEZONE}</timezone>`);
  });

  // f. The live copy's stored row is an anonymous summon OUTSIDE the window: the lookup
  // finds it, the card filter drops it, so X stays identity only. This is the case that
  // pins the card filter in the lookup (case c's summon row does not share the live id).
  it('f: a live copy whose only stored row is an anonymous summon outside the window is identity only', async () => {
    const channel = 'live-only-f';
    const liveId = `${channel}-x-summon`;
    await seedRow(
      channel,
      personalityId,
      personaX,
      'x outside summon text',
      new Date('2026-06-01T09:00:00Z'),
      liveId,
      SUMMON_MARKS
    );
    await seedSpeakerTurn(channel, new Date('2026-06-01T10:01:00Z'));
    await seedRow(
      channel,
      personalityId,
      personaB,
      'speaker newest',
      new Date('2026-06-01T10:03:00Z'),
      `${channel}-b-2`,
      ORDINARY_MARKS
    );
    const { roster, element } = await runBTurn(channel, [liveFromX(channel, liveId)], {
      crossChannelHistoryEnabled: true,
      maxMessages: 1,
    });

    expect(roster.get(personaX)?.nearbyOnly).toBe(true);
    expect(element).toBe(
      `<participant id="${personaX}"><name>${X_NAME}</name><pronouns>${X_PRONOUNS}</pronouns></participant>`
    );
    expect(element).not.toContain(X_CONTENT);
  });
});
