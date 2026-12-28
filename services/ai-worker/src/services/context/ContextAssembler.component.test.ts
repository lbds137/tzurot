/**
 * Component test: `ContextAssembler.assembleCore` against REAL PGLite.
 *
 * This un-stubs what `AIJobProcessor.component.test.ts` deliberately skips — that test
 * stubs the ENTIRE ContextStep because the real assembler reads Prisma, which its
 * harness didn't wire. Here we wire the REAL `PrismaContextDataSource` +
 * `UserService` + `PersonaResolver` over PGLite, seed real users/personas/history,
 * and assert the assembler re-derives the core surfaces from actual DB state.
 *
 * This is the real-data third of the producer→schema→consumer contract that the
 * Prisma-eviction epic deleted bot-client code against on the claim "the
 * worker re-derives identical context from rawAssemblyInputs":
 *  - producer half  → RawEnvelopeBuilder.test.ts (real builder conforms to schema)
 *  - mocked consumer → ContextAssembler.test.ts (assembleCore over faithful doubles)
 *  - real consumer   → THIS FILE (assembleCore over real PGLite)
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import { type DiscordEnvironment } from '@tzurot/common-types/types/schemas/discord';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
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
import { recordGuildMemberInfos } from '@tzurot/common-types/services/guildMemberInfoStore';
import { PrismaContextDataSource } from './PrismaContextDataSource.js';

const DISCORD_USER_ID = '123456789012345678';
const CHANNEL_ID = 'test-channel-987';
const GUILD_ID = 'test-guild-654';
// Cross-channel: a second/third channel for the same persona+personality.
const CHANNEL_ID_B = 'other-channel-111'; // gets an env-map entry
const CHANNEL_ID_C = 'other-channel-222'; // NO env entry → fallback decoration
// A different Discord user, @-mentioned to exercise the DB-fallback resolution.
const MENTIONED_DISCORD_ID = '999888777666555444';

describe('ContextAssembler.assembleCore — PGLite component', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let assembler: ContextAssembler;
  let userId: string;
  let personaId: string;
  let personalityId: string;
  let personality: LoadedPersonality;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;

    // User + default persona (the pair must be created atomically).
    userId = generateUserUuid(DISCORD_USER_ID);
    personaId = generatePersonaUuid('test-user', userId);
    await seedUserWithPersona(prisma, {
      userId,
      personaId,
      discordId: DISCORD_USER_ID,
      username: 'test-user',
      personaName: 'test-user',
    });
    // A non-default timezone so the assembled `userTimezone` proves a REAL read,
    // not the 'UTC' fallback.
    await prisma.user.update({ where: { id: userId }, data: { timezone: 'America/New_York' } });

    const systemPrompt = await prisma.systemPrompt.create({
      data: {
        id: generateSystemPromptUuid('assembler-int-prompt'),
        name: 'assembler-int-prompt',
        content: 'You are a test assistant.',
      },
    });
    personalityId = generatePersonalityUuid('assembler-int');
    await prisma.personality.create({
      data: {
        id: personalityId,
        name: 'AssemblerIntBot',
        slug: 'assembler-int',
        displayName: 'Assembler Int Bot',
        systemPromptId: systemPrompt.id,
        ownerId: userId,
        characterInfo: 'A test bot',
        personalityTraits: 'Helpful and deterministic',
      },
    });
    personality = { id: personalityId, name: 'AssemblerIntBot' } as LoadedPersonality;

    // Two channel-history rows (chronological); getChannelHistoryWindow reads them by
    // channelId. discordMessageId lets the trigger-exclusion test target one.
    const seedTurn = async (
      content: string,
      role: MessageRole,
      createdAt: Date,
      discordMessageId: string,
      channelId: string = CHANNEL_ID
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
    await seedTurn('first user turn', MessageRole.User, new Date('2026-06-01T10:00:00Z'), 'dm-1');
    await seedTurn(
      'assistant reply',
      MessageRole.Assistant,
      new Date('2026-06-01T10:01:00Z'),
      'dm-2'
    );
    // Cross-channel rows: same persona+personality, OTHER channels (B has an env
    // entry, C does not → exercises env-map decoration vs the shared fallback).
    await seedTurn(
      'cross-channel turn from B',
      MessageRole.User,
      new Date('2026-06-01T09:00:00Z'),
      'dm-b1',
      CHANNEL_ID_B
    );
    await seedTurn(
      'cross-channel turn from C',
      MessageRole.User,
      new Date('2026-06-01T08:00:00Z'),
      'dm-c1',
      CHANNEL_ID_C
    );

    // A second user + default persona, @-mentioned to drive the DB-fallback
    // mention resolution (the id is omitted from rawMentionedUsers below).
    const mentionedUserId = generateUserUuid(MENTIONED_DISCORD_ID);
    await seedUserWithPersona(prisma, {
      userId: mentionedUserId,
      personaId: generatePersonaUuid('mentioned-user', mentionedUserId),
      discordId: MENTIONED_DISCORD_ID,
      username: 'mentioned-user',
      personaName: 'Mentioned',
    });

    // A persisted voice message in a SEPARATE channel — the worker stores the
    // transcript AS the row's content (DB tier). Referenced from another turn,
    // it's not in the current channel's history, so enrichment appends its
    // transcript rather than deduping it.
    await seedTurn(
      'the persisted transcript',
      MessageRole.User,
      new Date('2026-06-01T07:00:00Z'),
      'voice-ref-1',
      'voice-channel-zzz'
    );

    assembler = new ContextAssembler({
      dataSource: new PrismaContextDataSource(prisma),
      userService: new UserService(prisma),
      personaResolver: new PersonaResolver(prisma),
      // The real store against the real (PGLite) database — the write path is
      // part of what these tiers exist to exercise.
      guildInfoRecorder: {
        record: (guildId, observations) => recordGuildMemberInfos(prisma, guildId, observations),
      },
    });
  }, 30000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  function jobContext(partial: Partial<JobContext> = {}): JobContext {
    return {
      userId: DISCORD_USER_ID,
      userName: 'test-user',
      channelId: CHANNEL_ID,
      serverId: GUILD_ID,
      rawAssemblyInputs: rawAssemblyInputsSchema.parse({ rawMessageContent: 'live trigger' }),
      turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
      ...partial,
    } as JobContext;
  }

  it('re-derives core surfaces from real DB state (user, timezone, history, persona)', async () => {
    const core = await assembler.assembleCore(jobContext(), personality, undefined);

    // User upsert resolved to the SEEDED internal user row.
    expect(core.userInternalId).toBe(userId);
    // Timezone read from the real user row (proves it's not the UTC fallback).
    expect(core.userTimezone).toBe('America/New_York');
    // History hydrated from the two seeded rows.
    const contents = core.history.map(m => m.content);
    expect(contents).toContain('first user turn');
    expect(contents).toContain('assistant reply');
    // A personal summon resolves SOME persona from the DB (the seeded default).
    expect(core.activePersonaId).not.toBeNull();
    // Raw message content passes through (no mentions to rewrite).
    expect(core.messageContent).toBe('live trigger');
  });

  it('excludes the trigger message from the assembled history', async () => {
    // dm-1 is a seeded row; naming it as the trigger drops it from the assembled
    // history (the worker filters the just-persisted trigger to avoid a double).
    const core = await assembler.assembleCore(
      jobContext({ triggerMessageId: 'dm-1' }),
      personality,
      undefined
    );
    const contents = core.history.map(m => m.content);
    expect(contents).not.toContain('first user turn'); // dm-1 excluded
    expect(contents).toContain('assistant reply'); // dm-2 retained
  });

  // ── Weigh-in / incognito assembly ──────────────────────────────────────────

  it('weigh-in on an empty channel still assembles (incognito: null persona, no epoch, no throw)', async () => {
    // Empty-channel weigh-in guard (the worker-side mirror of the bot's
    // synthetic-anchor path): a read-the-room poke at a channel with NO history
    // must assemble cleanly, not crash on an empty window. A default weigh-in
    // (incognito) nulls the persona and skips the persona-scoped epoch.
    const core = await assembler.assembleCore(
      jobContext({
        channelId: 'empty-channel-xyz',
        isWeighIn: true,
        // A mention token so the messageContent assertion DISTINGUISHES the
        // incognito short-circuit (passes through untouched) from the full
        // rewriter merely finding nothing — a plain string can't tell them apart.
        rawAssemblyInputs: rawAssemblyInputsSchema.parse({
          rawMessageContent: `read the room <@${MENTIONED_DISCORD_ID}>`,
        }),
      }),
      personality,
      undefined
    );
    expect(core.history).toEqual([]); // no rows seeded for this channel
    expect(core.activePersonaId).toBeNull(); // default-incognito weigh-in
    expect(core.contextEpoch).toBeUndefined(); // epoch skipped for incognito
    // Incognito skips resolveUserMentions: the mention token is NOT rewritten (no
    // anonymous-poke user upsert). The full-rewriter path WOULD resolve it (the
    // mentioned user is seeded), so the raw token proves the short-circuit fired.
    expect(core.messageContent).toBe(`read the room <@${MENTIONED_DISCORD_ID}>`);
  });

  it('weigh-in on the seeded channel still hydrates its recent history', async () => {
    // Weigh-in changes framing (anonymity), not channel-history hydration — the
    // current channel's recent turns are still read.
    const core = await assembler.assembleCore(
      jobContext({ isWeighIn: true }),
      personality,
      undefined
    );
    expect(core.activePersonaId).toBeNull();
    expect(core.history.map(m => m.content)).toContain('assistant reply');
  });

  // ── Cross-channel decoration (step 7) ──────────────────────────────────────

  it('assembles cross-channel history from other channels, excluding the current one', async () => {
    const core = await assembler.assembleCore(
      jobContext({
        rawAssemblyInputs: rawAssemblyInputsSchema.parse({
          rawMessageContent: 'live trigger',
          knownChannelEnvironments: {
            [CHANNEL_ID_B]: {
              type: 'guild',
              guild: { id: GUILD_ID, name: 'Test Guild' },
              channel: { id: CHANNEL_ID_B, name: 'other-channel', type: 'text' },
            },
          },
        }),
      }),
      personality,
      { crossChannelHistoryEnabled: true } as ResolvedConfigOverrides
    );

    expect(core.crossChannelHistory).toBeDefined();
    const groups = core.crossChannelHistory ?? [];
    const allContent = groups.flatMap(g => g.messages.map(m => m.content));
    // Both other channels' rows are fetched (the real persona-scoped DB query).
    expect(allContent).toContain('cross-channel turn from B');
    expect(allContent).toContain('cross-channel turn from C');
    // The CURRENT channel's own history is NOT duplicated into the cross set.
    expect(allContent).not.toContain('assistant reply');

    // Decoration: B uses the env-map entry; C (no entry) uses the shared fallback.
    const byChannel = (id: string): DiscordEnvironment | undefined =>
      groups.find(g => g.channelEnvironment.channel.id === id)?.channelEnvironment;
    // Presence first, so a MISSING group fails as "expected undefined to be
    // defined" rather than as an ambiguous wrong-name mismatch below.
    const envB = byChannel(CHANNEL_ID_B);
    const envC = byChannel(CHANNEL_ID_C);
    expect(envB).toBeDefined();
    expect(envC).toBeDefined();
    expect(envB?.channel.name).toBe('other-channel');
    expect(envC?.channel.name).toBe('unknown-channel');
  });

  // ── Content rewriting via real DB-fallback mention resolution (step 6) ──────

  it('rewrites a user mention via the DB fallback (mention absent from rawMentionedUsers)', async () => {
    // The mention id is NOT in rawMentionedUsers, so the shared kernel must fall
    // back to findUserByDiscordId → resolve the seeded user's persona, then
    // rewrite. A personal summon (no weigh-in) so rewriting runs.
    const core = await assembler.assembleCore(
      jobContext({
        rawAssemblyInputs: rawAssemblyInputsSchema.parse({
          rawMessageContent: `hey <@${MENTIONED_DISCORD_ID}> look at this`,
        }),
      }),
      personality,
      undefined
    );

    // The raw mention token was rewritten (resolved through the DB fallback).
    expect(core.messageContent).not.toContain(`<@${MENTIONED_DISCORD_ID}>`);
    // The mentioned user has no history row, so they are no conversation
    // participant: the seeded persona's preferred name ('Mentioned') must NOT
    // surface — the DB username ships instead.
    expect(core.messageContent).toBe('hey @mentioned-user look at this');
  });

  // ── Reference enrichment (step 5): voice transcript + dedup ─────────────────

  it('appends a referenced voice message’s DB-persisted transcript', async () => {
    const core = await assembler.assembleCore(
      jobContext({
        rawAssemblyInputs: rawAssemblyInputsSchema.parse({
          rawMessageContent: 'live trigger',
          rawReferencedMessages: [
            {
              referenceNumber: 1,
              discordMessageId: 'voice-ref-1',
              discordUserId: MENTIONED_DISCORD_ID,
              authorUsername: 'mentioned-user',
              authorDisplayName: 'Mentioned',
              content: 'a voice message',
              embeds: '',
              timestamp: new Date('2026-06-01T07:00:00Z').toISOString(),
              locationContext: '<location>here</location>',
              attachments: [
                { url: 'http://x/voice.ogg', contentType: 'audio/ogg', isVoiceMessage: true },
              ],
            },
          ],
        }),
      }),
      personality,
      undefined
    );

    const ref = core.referencedMessages?.find(r => r.discordMessageId === 'voice-ref-1');
    expect(ref).toBeDefined();
    // Exact shape: the DB-derived transcript was APPENDED to the original content
    // (not replacing it). `toBe` catches an append→replace regression `toContain`
    // would miss.
    expect(ref?.content).toBe('a voice message\n\n[Voice transcript]: the persisted transcript');
  });

  it('marks a reference that duplicates an assembled-history message as deduplicated', async () => {
    // dm-2 (assistant reply) is in the current channel's assembled history, so a
    // reference to it is a duplicate and is collapsed to a dedup stub.
    const core = await assembler.assembleCore(
      jobContext({
        rawAssemblyInputs: rawAssemblyInputsSchema.parse({
          rawMessageContent: 'live trigger',
          rawReferencedMessages: [
            {
              referenceNumber: 1,
              discordMessageId: 'dm-2',
              discordUserId: DISCORD_USER_ID,
              authorUsername: 'test-user',
              authorDisplayName: 'test-user',
              content: 'assistant reply',
              embeds: '',
              timestamp: new Date('2026-06-01T10:01:00Z').toISOString(),
              locationContext: '<location>here</location>',
            },
          ],
        }),
      }),
      personality,
      undefined
    );

    const ref = core.referencedMessages?.find(r => r.discordMessageId === 'dm-2');
    expect(ref?.isDeduplicated).toBe(true);
    // Lock the stub SHAPE, not just the flag: the reference number survives and a
    // non-bot-authored ref keeps a content preview of the original.
    expect(ref?.referenceNumber).toBe(1);
    expect(ref?.content).toBe('assistant reply');
  });

  // ── Denylist BLOCK filter on stored history ────────────────────────────────

  describe('denylist context filter on stored history', () => {
    const DENY_CHANNEL = 'deny-channel-777';
    const DENIED_DISCORD_ID = '555000111222333444';
    const MUTED_DISCORD_ID = '555000111222333555';
    const DENIED_QUOTE = 'DENIED-QUOTE-TEXT';
    const MUTED_QUOTE = 'MUTED-QUOTE-TEXT';

    beforeAll(async () => {
      const deniedUserId = generateUserUuid(DENIED_DISCORD_ID);
      const deniedPersonaId = generatePersonaUuid('denied-user', deniedUserId);
      await seedUserWithPersona(prisma, {
        userId: deniedUserId,
        personaId: deniedPersonaId,
        discordId: DENIED_DISCORD_ID,
        username: 'denied-user',
        personaName: 'Denied',
      });
      const seed = async (
        content: string,
        role: MessageRole,
        minute: number,
        owner: string,
        metadata?: Record<string, unknown>
      ): Promise<void> => {
        const createdAt = new Date(Date.UTC(2026, 5, 2, 10, minute));
        await prisma.conversationHistory.create({
          data: {
            id: generateConversationHistoryUuid(DENY_CHANNEL, personalityId, owner, createdAt),
            channelId: DENY_CHANNEL,
            guildId: GUILD_ID,
            personalityId,
            personaId: owner,
            role,
            content,
            discordMessageId: [`deny-${minute}`],
            createdAt,
            ...(metadata === undefined ? {} : { messageMetadata: metadata as object }),
          },
        });
      };
      const storedRef = (authorDiscordId: string, content: string): Record<string, unknown> => ({
        discordMessageId: `ref-${authorDiscordId}`,
        // Same channel, so the channel-scope reference filter keeps the entry.
        sourceChannelId: DENY_CHANNEL,
        authorUsername: 'someone',
        authorDisplayName: 'Someone',
        authorDiscordId,
        content,
        timestamp: '2026-06-01T09:00:00.000Z',
        locationContext: '<location>elsewhere</location>',
      });
      await seed('ALLOWED-FIRST', MessageRole.User, 0, personaId);
      // The denied user's rows sit in the MIDDLE of the window.
      await seed('DENIED-USER-ROW', MessageRole.User, 1, deniedPersonaId);
      await seed('DENIED-ASSISTANT-ROW', MessageRole.Assistant, 2, deniedPersonaId);
      await seed('ALLOWED-WITH-QUOTES', MessageRole.User, 3, personaId, {
        referencedMessages: [
          storedRef(DENIED_DISCORD_ID, DENIED_QUOTE),
          storedRef(MUTED_DISCORD_ID, MUTED_QUOTE),
        ],
      });
      await seed('ALLOWED-LAST', MessageRole.Assistant, 4, personaId);
    }, 30000);

    function denyContext(blocked?: string[]): JobContext {
      return jobContext({
        channelId: DENY_CHANNEL,
        rawAssemblyInputs: rawAssemblyInputsSchema.parse({
          rawMessageContent: 'live trigger',
          ...(blocked === undefined ? {} : { rawBlockDeniedDiscordIds: blocked }),
        }),
      });
    }

    it('drops the denied user and assistant rows from the middle of the window', async () => {
      const core = await assembler.assembleCore(
        denyContext([DENIED_DISCORD_ID]),
        personality,
        undefined
      );

      expect(core.history.map(m => m.content)).toEqual([
        'ALLOWED-FIRST',
        'ALLOWED-WITH-QUOTES',
        'ALLOWED-LAST',
      ]);
    });

    it('hides a denied author quoted in an allowed row and leaves a MUTE author untouched', async () => {
      const core = await assembler.assembleCore(
        denyContext([DENIED_DISCORD_ID]),
        personality,
        undefined
      );

      const carrier = core.history.find(m => m.content === 'ALLOWED-WITH-QUOTES');
      const refs = carrier?.messageMetadata?.referencedMessages ?? [];
      expect(JSON.stringify(refs)).not.toContain(DENIED_QUOTE);
      expect(refs.some(r => r.content === 'message hidden')).toBe(true);
      // MUTE is never listed in the envelope, so that author's quote survives.
      expect(refs.some(r => r.content === MUTED_QUOTE)).toBe(true);
    });

    it('filters nothing when the envelope field is absent', async () => {
      const core = await assembler.assembleCore(denyContext(), personality, undefined);

      const contents = core.history.map(m => m.content);
      expect(contents).toContain('DENIED-USER-ROW');
      expect(contents).toContain('DENIED-ASSISTANT-ROW');
      const carrier = core.history.find(m => m.content === 'ALLOWED-WITH-QUOTES');
      expect(JSON.stringify(carrier?.messageMetadata)).toContain(DENIED_QUOTE);
    });

    describe('extended-context (live) copies', () => {
      const ECHO_ID = 'echo-old-1';

      beforeAll(async () => {
        // The denied user's stored row for a relay-echo, in ANOTHER channel so it is
        // outside this channel's window: it is never dropped from the window, so only
        // the persona recovered from this row identifies the live echo (its id also
        // reaches `deniedMessageIds` through the message-id lookup, as it is owned by
        // the denied persona).
        const deniedUserId = generateUserUuid(DENIED_DISCORD_ID);
        const deniedPersonaId = generatePersonaUuid('denied-user', deniedUserId);
        const createdAt = new Date(Date.UTC(2026, 5, 2, 9, 0));
        await prisma.conversationHistory.create({
          data: {
            id: generateConversationHistoryUuid(
              'deny-elsewhere',
              personalityId,
              deniedPersonaId,
              createdAt
            ),
            channelId: 'deny-elsewhere',
            guildId: GUILD_ID,
            personalityId,
            personaId: deniedPersonaId,
            role: MessageRole.User,
            content: 'ECHO-STORED-ROW',
            discordMessageId: [ECHO_ID],
            createdAt,
          },
        });
      }, 30000);

      const liveMessages = [
        // Live copy of the dropped assistant row `deny-2`: a character's webhook
        // reply carries no denied author id, so bot-client's live filter keeps it.
        {
          role: MessageRole.Assistant,
          content: 'LIVE-COPY-OF-DENIED-ASSISTANT',
          createdAt: '2026-06-02T10:02:00.000Z',
          personaId: 'assistant',
          discordMessageId: ['deny-2'],
        },
        // Relay-echo: bot-authored, no resolvable persona, recovered by message id.
        {
          role: MessageRole.User,
          content: 'LIVE-RELAY-ECHO',
          createdAt: '2026-06-02T10:05:00.000Z',
          discordUsername: 'relay-webhook',
          discordMessageId: [ECHO_ID],
        },
        {
          role: MessageRole.Assistant,
          content: 'LIVE-ALLOWED',
          createdAt: '2026-06-02T10:06:00.000Z',
          personaId: 'assistant',
          discordMessageId: ['live-ok-1'],
        },
      ];

      function extendedContext(blocked?: string[]): JobContext {
        return jobContext({
          channelId: DENY_CHANNEL,
          rawAssemblyInputs: rawAssemblyInputsSchema.parse({
            rawMessageContent: 'live trigger',
            rawExtendedContextMessages: liveMessages,
            ...(blocked === undefined ? {} : { rawBlockDeniedDiscordIds: blocked }),
          }),
        });
      }

      it('control: without a denylist the stored row dedupes its live copy and the echo appears', async () => {
        const core = await assembler.assembleCore(extendedContext(), personality, undefined);

        const contents = core.history.map(m => m.content);
        // The stored row is the dedupe anchor: it keeps its live copy out.
        expect(contents).toContain('DENIED-ASSISTANT-ROW');
        expect(contents).not.toContain('LIVE-COPY-OF-DENIED-ASSISTANT');
        expect(contents).toContain('LIVE-RELAY-ECHO');
        expect(contents).toContain('LIVE-ALLOWED');
      });

      it('drops the live copy of a dropped stored row, which the merge would otherwise append', async () => {
        const core = await assembler.assembleCore(
          extendedContext([DENIED_DISCORD_ID]),
          personality,
          undefined
        );

        const contents = core.history.map(m => m.content);
        expect(contents).not.toContain('LIVE-COPY-OF-DENIED-ASSISTANT');
        expect(contents).not.toContain('DENIED-ASSISTANT-ROW');
        expect(contents).toContain('LIVE-ALLOWED');
        expect(contents).toContain('ALLOWED-FIRST');
      });

      it('drops a relay-echo whose recovered identity is a denied persona', async () => {
        const core = await assembler.assembleCore(
          extendedContext([DENIED_DISCORD_ID]),
          personality,
          undefined
        );

        const contents = core.history.map(m => m.content);
        expect(contents).not.toContain('LIVE-RELAY-ECHO');
        expect(contents).toContain('LIVE-ALLOWED');
        expect(contents).toContain('ALLOWED-LAST');
      });

      describe('stored row of a sibling personality, outside the personality-scoped window', () => {
        const SIB_CHANNEL = 'deny-sibling-channel';
        // History scoped to the current personality, so the sibling's rows are not fetched.
        const scopedOverrides = {
          shareHistoryAcrossPersonalities: 'never',
        } as ResolvedConfigOverrides;

        const siblingLive = [
          // A character's webhook reply to the denied user: no denied author id, so
          // only its stored row (owned by the denied persona) identifies it.
          {
            role: MessageRole.Assistant,
            content: 'LIVE-SIBLING-REPLY-TO-DENIED',
            createdAt: '2026-06-03T10:02:00.000Z',
            personaId: 'assistant',
            discordMessageId: ['sib-denied-reply'],
          },
          {
            role: MessageRole.Assistant,
            content: 'LIVE-SIBLING-REPLY-ALLOWED',
            createdAt: '2026-06-03T10:03:00.000Z',
            personaId: 'assistant',
            discordMessageId: ['sib-allowed-reply'],
          },
        ];

        beforeAll(async () => {
          const deniedUserId = generateUserUuid(DENIED_DISCORD_ID);
          const deniedPersonaId = generatePersonaUuid('denied-user', deniedUserId);
          const siblingPrompt = await prisma.systemPrompt.create({
            data: {
              id: generateSystemPromptUuid('assembler-sibling-prompt'),
              name: 'assembler-sibling-prompt',
              content: 'You are a sibling test assistant.',
            },
          });
          const siblingId = generatePersonalityUuid('assembler-sibling');
          await prisma.personality.create({
            data: {
              id: siblingId,
              name: 'AssemblerSiblingBot',
              slug: 'assembler-sibling',
              displayName: 'Assembler Sibling Bot',
              systemPromptId: siblingPrompt.id,
              ownerId: userId,
              characterInfo: 'A sibling test bot',
              personalityTraits: 'Helpful and deterministic',
            },
          });
          const seed = async (
            content: string,
            role: MessageRole,
            minute: number,
            owningPersonalityId: string,
            owner: string,
            messageId: string
          ): Promise<void> => {
            const createdAt = new Date(Date.UTC(2026, 5, 3, 10, minute));
            await prisma.conversationHistory.create({
              data: {
                id: generateConversationHistoryUuid(
                  SIB_CHANNEL,
                  owningPersonalityId,
                  owner,
                  createdAt
                ),
                channelId: SIB_CHANNEL,
                guildId: GUILD_ID,
                personalityId: owningPersonalityId,
                personaId: owner,
                role,
                content,
                discordMessageId: [messageId],
                createdAt,
              },
            });
          };
          await seed(
            'SIB-ALLOWED-IN-WINDOW',
            MessageRole.User,
            0,
            personalityId,
            personaId,
            'sib-0'
          );
          await seed(
            'SIB-DENIED-STORED',
            MessageRole.Assistant,
            2,
            siblingId,
            deniedPersonaId,
            'sib-denied-reply'
          );
          await seed(
            'SIB-ALLOWED-STORED',
            MessageRole.Assistant,
            3,
            siblingId,
            personaId,
            'sib-allowed-reply'
          );
        }, 30000);

        function siblingContext(blocked?: string[]): JobContext {
          return jobContext({
            channelId: SIB_CHANNEL,
            rawAssemblyInputs: rawAssemblyInputsSchema.parse({
              rawMessageContent: 'live trigger',
              rawExtendedContextMessages: siblingLive,
              ...(blocked === undefined ? {} : { rawBlockDeniedDiscordIds: blocked }),
            }),
          });
        }

        it('control: without a denylist both live replies are appended (their stored rows are outside the window)', async () => {
          const core = await assembler.assembleCore(siblingContext(), personality, scopedOverrides);

          const contents = core.history.map(m => m.content);
          expect(contents).toContain('SIB-ALLOWED-IN-WINDOW');
          expect(contents).not.toContain('SIB-DENIED-STORED');
          expect(contents).toContain('LIVE-SIBLING-REPLY-TO-DENIED');
          expect(contents).toContain('LIVE-SIBLING-REPLY-ALLOWED');
        });

        it('drops the live reply whose out-of-window stored row belongs to the denied persona, keeping its allowed twin', async () => {
          const core = await assembler.assembleCore(
            siblingContext([DENIED_DISCORD_ID]),
            personality,
            scopedOverrides
          );

          const contents = core.history.map(m => m.content);
          expect(contents).not.toContain('LIVE-SIBLING-REPLY-TO-DENIED');
          expect(contents).toContain('LIVE-SIBLING-REPLY-ALLOWED');
          expect(contents).toContain('SIB-ALLOWED-IN-WINDOW');
        });
      });
    });

    it('drops a denied persona’s rows from cross-channel history', async () => {
      const crossContext = (blocked?: string[]): JobContext =>
        jobContext({
          rawAssemblyInputs: rawAssemblyInputsSchema.parse({
            rawMessageContent: 'live trigger',
            ...(blocked === undefined ? {} : { rawBlockDeniedDiscordIds: blocked }),
          }),
        });
      const crossContent = async (blocked?: string[]): Promise<string[]> => {
        const core = await assembler.assembleCore(crossContext(blocked), personality, {
          crossChannelHistoryEnabled: true,
        } as ResolvedConfigOverrides);
        return (core.crossChannelHistory ?? []).flatMap(g => g.messages.map(m => m.content));
      };

      // Cross-channel history is the ACTIVE persona's rows, so the denied persona
      // here is the active user's own: the control proves the rows are fetched.
      expect(await crossContent()).toContain('cross-channel turn from B');
      const denied = await crossContent([DISCORD_USER_ID]);
      expect(denied).not.toContain('cross-channel turn from B');
      expect(denied).not.toContain('cross-channel turn from C');
    });
  });

  describe('people who are only in the window', () => {
    const BYSTANDER_ID = '314159265358979001';
    const REACTOR_ID = '314159265358979002';
    const MENTION_ID = '314159265358979003';
    const HOLDER_ID = '314159265358979004';

    function freshAssembler(): ContextAssembler {
      return new ContextAssembler({
        dataSource: new PrismaContextDataSource(prisma),
        userService: new UserService(prisma),
        personaResolver: new PersonaResolver(prisma),
        guildInfoRecorder: {
          record: (guildId, observations) => recordGuildMemberInfos(prisma, guildId, observations),
        },
      });
    }

    it('creates no account, persona or guild-info row for an author, reactor or mention with no account', async () => {
      const ids = [BYSTANDER_ID, REACTOR_ID, MENTION_ID];
      const core = await freshAssembler().assembleCore(
        jobContext({
          rawAssemblyInputs: rawAssemblyInputsSchema.parse({
            rawMessageContent: `look at <@${MENTION_ID}>`,
            rawMentionedUsers: [
              { discordId: MENTION_ID, username: 'mention-bystander', displayName: 'Mention Name' },
            ],
            rawExtendedContextMessages: [
              {
                id: 'd-bystander',
                role: MessageRole.User,
                content: 'bystander says hi',
                createdAt: '2026-06-02T00:00:00.000Z',
                personaId: `discord:${BYSTANDER_ID}`,
                personaName: 'Bystander Name',
                discordMessageId: ['d-bystander'],
                messageMetadata: {
                  reactions: [
                    {
                      emoji: '👍',
                      reactors: [
                        { personaId: `discord:${REACTOR_ID}`, displayName: 'Reactor Name' },
                      ],
                    },
                  ],
                },
              },
            ],
            rawExtendedContextUsers: [
              { discordId: BYSTANDER_ID, username: 'bystander', displayName: 'Bystander Name' },
            ],
            rawReactorUsers: [
              { discordId: REACTOR_ID, username: 'reactor', displayName: 'Reactor Name' },
            ],
            rawParticipantGuildInfo: { [`discord:${BYSTANDER_ID}`]: { roles: ['Member'] } },
          }),
        }),
        personality,
        undefined
      );

      expect(await prisma.user.count({ where: { discordId: { in: ids } } })).toBe(0);
      expect(await prisma.persona.count({ where: { owner: { discordId: { in: ids } } } })).toBe(0);
      expect(
        await prisma.userGuildInfo.count({
          where: { guildId: GUILD_ID, user: { discordId: { in: ids } } },
        })
      ).toBe(0);

      expect(JSON.stringify(core.history)).toContain('bystander says hi');
      expect(JSON.stringify(core.history)).toContain('Bystander Name');
      expect(core.messageContent).toContain('@Mention Name');
      // The reactor with no account stays on the reaction, blanked, with its name.
      const bystanderRow = core.history.find(m => m.id === 'd-bystander');
      expect(bystanderRow?.messageMetadata?.reactions).toEqual([
        { emoji: '👍', reactors: [{ personaId: '', displayName: 'Reactor Name' }] },
      ]);
      expect(JSON.stringify(core.history)).not.toContain('discord:');
    });

    it('still creates nothing when the bystander’s account was deleted beforehand', async () => {
      const userId = generateUserUuid(BYSTANDER_ID);
      await seedUserWithPersona(prisma, {
        userId,
        personaId: generatePersonaUuid('bystander', userId),
        discordId: BYSTANDER_ID,
        username: 'bystander',
        personaName: 'bystander',
      });
      await prisma.user.delete({ where: { id: userId } });

      const core = await freshAssembler().assembleCore(
        jobContext({
          rawAssemblyInputs: rawAssemblyInputsSchema.parse({
            rawMessageContent: 'live trigger',
            rawExtendedContextMessages: [
              {
                id: 'd-gone',
                role: MessageRole.User,
                content: 'gone user says hi',
                createdAt: '2026-06-02T00:00:00.000Z',
                personaId: `discord:${BYSTANDER_ID}`,
                discordMessageId: ['d-gone'],
              },
            ],
            rawExtendedContextUsers: [
              { discordId: BYSTANDER_ID, username: 'bystander', displayName: 'Bystander Name' },
            ],
          }),
        }),
        personality,
        undefined
      );

      expect(await prisma.user.count({ where: { discordId: BYSTANDER_ID } })).toBe(0);
      expect(await prisma.persona.count({ where: { owner: { discordId: BYSTANDER_ID } } })).toBe(0);
      expect(
        await prisma.userGuildInfo.count({
          where: { guildId: GUILD_ID, user: { discordId: BYSTANDER_ID } },
        })
      ).toBe(0);
      expect(JSON.stringify(core.history)).toContain('gone user says hi');
    });

    it('leaves an existing account’s activity and retention columns untouched when it is only in the window', async () => {
      const userId = generateUserUuid(HOLDER_ID);
      const holderPersonaId = generatePersonaUuid('holder', userId);
      await seedUserWithPersona(prisma, {
        userId,
        personaId: holderPersonaId,
        discordId: HOLDER_ID,
        username: 'holder',
        personaName: 'holder',
      });
      const lastActiveAt = new Date('2026-01-01T00:00:00Z');
      const dmUndeliverableSince = new Date('2026-02-01T00:00:00Z');
      const discordAccountGoneAt = new Date('2026-02-02T00:00:00Z');
      const retentionNotifiedAt = new Date('2026-02-03T00:00:00Z');
      const retentionRemindedAt = new Date('2026-02-04T00:00:00Z');
      await prisma.user.update({
        where: { id: userId },
        data: {
          lastActiveAt,
          dmUndeliverableSince,
          discordAccountGoneAt,
          retentionNotifiedAt,
          retentionRemindedAt,
        },
      });

      const core = await freshAssembler().assembleCore(
        jobContext({
          rawAssemblyInputs: rawAssemblyInputsSchema.parse({
            rawMessageContent: 'live trigger',
            rawExtendedContextMessages: [
              {
                id: 'd-holder',
                role: MessageRole.User,
                content: 'holder in the window',
                createdAt: '2026-06-02T00:00:00.000Z',
                personaId: `discord:${HOLDER_ID}`,
                discordMessageId: ['d-holder'],
              },
            ],
            rawExtendedContextUsers: [
              { discordId: HOLDER_ID, username: 'holder', displayName: 'Holder' },
            ],
          }),
        }),
        personality,
        undefined
      );

      const row = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      expect(row.lastActiveAt).toEqual(lastActiveAt);
      expect(row.dmUndeliverableSince).toEqual(dmUndeliverableSince);
      expect(row.discordAccountGoneAt).toEqual(discordAccountGoneAt);
      expect(row.retentionNotifiedAt).toEqual(retentionNotifiedAt);
      expect(row.retentionRemindedAt).toEqual(retentionRemindedAt);
      expect(await prisma.userGuildInfo.count({ where: { userId, guildId: GUILD_ID } })).toBe(0);
      // The persona still resolves for an account holder in the window.
      expect(core.history.find(m => m.id === 'd-holder')?.personaId).toBe(holderPersonaId);
    });

    it('stamps the active speaker and records their guild membership on their turn', async () => {
      const before = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      await prisma.user.update({
        where: { id: userId },
        data: { lastActiveAt: new Date('2026-01-01T00:00:00Z') },
      });
      // A fresh UserService: the active-speaker stamp runs on a cache miss.
      await freshAssembler().assembleCore(
        jobContext({
          rawAssemblyInputs: rawAssemblyInputsSchema.parse({
            rawMessageContent: 'live trigger',
            rawActiveGuildMemberInfo: { roles: ['Mod'] },
          }),
        }),
        personality,
        undefined
      );

      const after = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      expect(after.lastActiveAt?.getTime()).toBeGreaterThan(
        new Date('2026-01-01T00:00:00Z').getTime()
      );
      await vi.waitFor(async () => {
        const info = await prisma.userGuildInfo.findUnique({
          where: { userId_guildId: { userId, guildId: GUILD_ID } },
        });
        expect(info?.roles).toEqual(['Mod']);
      });
      // Restore the seeded activity stamp so the other cases keep their baseline.
      await prisma.user.update({
        where: { id: userId },
        data: { lastActiveAt: before.lastActiveAt },
      });
    });
  });
});
