/**
 * Component test: the cross-channel reply summary, end to end over PGLite.
 *
 * Real `PrismaContextDataSource`, real `ContextAssembler` cross-channel path and
 * real `CrossChannelSerializer`: seeded history rows and memory rows go in, the
 * prompt's `<prior_conversations>` XML comes out. Nothing between is mocked.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type CrossChannelHistoryGroupEntry } from '@tzurot/common-types/types/schemas/message';
import { rawAssemblyInputsSchema } from '@tzurot/common-types/types/schemas/rawEnvelope';
import {
  generateUserUuid,
  generatePersonaUuid,
  generatePersonalityUuid,
  generateSystemPromptUuid,
  generateConversationHistoryUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { UserService, PersonaResolver } from '@tzurot/identity';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { ContextAssembler } from './ContextAssembler.js';
import { serializeCrossChannelHistory } from './CrossChannelSerializer.js';
import { PrismaContextDataSource } from './PrismaContextDataSource.js';

const DISCORD_USER_ID = '123456789012345678';
const CURRENT_CHANNEL = 'current-channel';
const OTHER_A = 'other-channel-a';
const OTHER_B = 'other-channel-b';
const GUILD_ID = 'test-guild';

const ORIGINAL_A = 'original long reply from channel A. '.repeat(200);
const SUMMARY_A = 'stored summary of the channel A reply';
const UNSUMMARIZED_B = 'reply from channel B that has no memory row';

describe('cross-channel summary render (component)', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let assembler: ContextAssembler;
  let personality: LoadedPersonality;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    const userId = generateUserUuid(DISCORD_USER_ID);
    const personaId = generatePersonaUuid('summary-user', userId);
    await seedUserWithPersona(prisma, {
      userId,
      personaId,
      discordId: DISCORD_USER_ID,
      username: 'summary-user',
      personaName: 'summary-user',
    });
    const systemPrompt = await prisma.systemPrompt.create({
      data: {
        id: generateSystemPromptUuid('cross-summary-prompt'),
        name: 'cross-summary-prompt',
        content: 'You are a test assistant.',
      },
    });
    const personalityId = generatePersonalityUuid('cross-summary');
    await prisma.personality.create({
      data: {
        id: personalityId,
        name: 'CrossSummaryBot',
        slug: 'cross-summary',
        displayName: 'Cross Summary Bot',
        systemPromptId: systemPrompt.id,
        ownerId: userId,
        characterInfo: 'A test bot',
        personalityTraits: 'Deterministic',
      },
    });
    personality = { id: personalityId, name: 'CrossSummaryBot' } as LoadedPersonality;

    const seedRow = async (
      channelId: string,
      role: MessageRole,
      content: string,
      discordMessageId: string,
      createdAt: Date
    ): Promise<void> => {
      await prisma.conversationHistory.create({
        data: {
          id: generateConversationHistoryUuid(channelId, personalityId, personaId, createdAt),
          channelId,
          guildId: GUILD_ID,
          personalityId,
          personaId,
          role,
          content,
          discordMessageId: [discordMessageId],
          createdAt,
        },
      });
    };
    const at = (minute: number): Date => new Date(Date.UTC(2026, 5, 1, 10, minute));
    await seedRow(OTHER_A, MessageRole.User, 'question in A', 'a-user', at(0));
    await seedRow(OTHER_A, MessageRole.Assistant, ORIGINAL_A, 'a-reply', at(1));
    await seedRow(OTHER_B, MessageRole.User, 'question in B', 'b-user', at(2));
    await seedRow(OTHER_B, MessageRole.Assistant, UNSUMMARIZED_B, 'b-reply', at(3));

    await prisma.$executeRaw`
      INSERT INTO memories
        (id, personality_id, persona_id, content, message_ids, senders, visibility,
         summary_status, assistant_summary, chunk_group_id, created_at, updated_at)
      VALUES
        (${'10000000-0000-0000-0000-000000000001'}::uuid, ${personalityId}::uuid,
         ${personaId}::uuid, 'memory content', ${['a-user']}::text[], '{}'::text[],
         'normal', 'done', ${SUMMARY_A}, null::uuid, NOW(), NOW())
    `;

    assembler = new ContextAssembler({
      dataSource: new PrismaContextDataSource(prisma),
      userService: new UserService(prisma),
      personaResolver: new PersonaResolver(prisma),
      guildInfoRecorder: { record: () => Promise.resolve() },
    });
  }, 30000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  async function assembleGroups(): Promise<CrossChannelHistoryGroupEntry[]> {
    const jobContext = {
      userId: DISCORD_USER_ID,
      userName: 'summary-user',
      channelId: CURRENT_CHANNEL,
      serverId: GUILD_ID,
      rawAssemblyInputs: rawAssemblyInputsSchema.parse({ rawMessageContent: 'live trigger' }),
      turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
    } as JobContext;
    const core = await assembler.assembleCore(jobContext, personality, {
      crossChannelHistoryEnabled: true,
      sameChannelRenderMode: 'summarized',
    } as ResolvedConfigOverrides);
    return core.crossChannelHistory ?? [];
  }

  function serialize(groups: CrossChannelHistoryGroupEntry[], budget: number): string {
    return serializeCrossChannelHistory(groups, personality.name, budget, personality.id, {
      realMessagesEnabled: false,
      headerSpoofNeutralizeEnabled: false,
      headerIdTags: new Map(),
      timezone: undefined,
    }).xml;
  }

  it('renders the stored summary in place of the reply, and the reply with no memory in full', async () => {
    const xml = serialize(await assembleGroups(), 100_000);

    expect(xml).toContain(SUMMARY_A);
    expect(xml).toContain('rendered="summary"');
    expect(xml).not.toContain('original long reply from channel A.');
    expect(xml).toContain(UNSUMMARIZED_B);
  });

  it('measures the budget on the summary, not on the original reply', async () => {
    // Far below the original reply's size, comfortably above both rendered channels.
    const xml = serialize(await assembleGroups(), 800);

    expect(xml).toContain(SUMMARY_A);
    expect(xml).toContain('question in A');
    expect(xml).toContain(UNSUMMARIZED_B);
  });
});
