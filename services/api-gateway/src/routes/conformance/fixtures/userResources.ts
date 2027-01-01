/**
 * Conformance fixtures: user-audience resource routes
 * (channel activation, channel config overrides, usage, history, NSFW,
 * wallet/BYOK, voice resolution, voices).
 *
 * External-provider routes (voice CRUD against ElevenLabs/Mistral, wallet
 * key probing) can't reach their success path without a third-party
 * round-trip; those are skipped with reasons. Empty-state reads still
 * exercise the full schema envelope.
 */

import { encryptApiKey } from '@tzurot/common-types/utils/encryption';

import type { ConformanceEntry, SeedContext } from './types.js';
import { createPersonality } from './seedHelpers.js';

const CHANNEL_SNOWFLAKE = '800000000000000001';
const GUILD_SNOWFLAKE = '800000000000000002';
const HISTORY_UNDO_SLUG = 'conf-history-undo';
const REASONING_MESSAGE_ID = '800000000000000031';
const REASONING_ROW_ID = '5c110000-0000-4000-8000-000000000001';
const EDITABLE_MESSAGE_ID = '800000000000000032';
const EDITABLE_ROW_ID = '5c110000-0000-4000-8000-000000000002';
const EDIT_MESSAGE_ID = '800000000000000033';
const EDIT_ROW_ID = '5c110000-0000-4000-8000-000000000003';
const TTS_REGEN_MESSAGE_ID = '800000000000000038';
const TTS_REGEN_ROW_ID = '5c110000-0000-4000-8000-000000000008';
const EDIT_CHECK_MESSAGE_ID = '800000000000000034';
const EDIT_CHECK_ROW_ID = '5c110000-0000-4000-8000-000000000004';
const REROLL_CHECK_MESSAGE_ID = '800000000000000035';
const REROLL_CHECK_ROW_ID = '5c110000-0000-4000-8000-000000000005';
const REROLL_MESSAGE_ID = '800000000000000036';
const REROLL_ROW_ID = '5c110000-0000-4000-8000-000000000006';
const REROLL_ABORT_MESSAGE_ID = '800000000000000037';
const REROLL_ABORT_ROW_ID = '5c110000-0000-4000-8000-000000000007';
const HISTORY_BROWSE_ROW_ID = '5c110000-0000-4000-8000-000000000009';

/** Insert the actor's (latest, live) assistant reply that a reroll route reads. */
async function seedRerollableReply(
  ctx: SeedContext,
  slug: string,
  rowId: string,
  messageId: string
): Promise<void> {
  const { id: personalityId } = await createPersonality(ctx, slug);
  await ctx.prisma.conversationHistory.create({
    data: {
      id: rowId,
      channelId: CHANNEL_SNOWFLAKE,
      guildId: GUILD_SNOWFLAKE,
      personalityId,
      personaId: ctx.actorPersonaId,
      role: 'assistant',
      content: 'A conformance assistant turn to reroll.',
      discordMessageId: [messageId],
    },
  });
}

/**
 * Insert a BYOK wallet row directly. The set route validates keys against
 * the live provider before storing, so API-level seeding isn't possible —
 * but list/remove only read the stored row, and their handlers are fully
 * exercisable over a directly-inserted one.
 */
async function seedWalletKey(ctx: SeedContext, id: string, provider: string): Promise<void> {
  const encrypted = encryptApiKey(`conf-harness-${provider}-key`);
  await ctx.prisma.userApiKey.create({
    data: {
      id,
      userId: ctx.actorUserId,
      provider,
      iv: encrypted.iv,
      content: encrypted.content,
      tag: encrypted.tag,
    },
  });
}

/** Activate a personality in a channel so channel reads have a row. */
async function activateChannel(ctx: SeedContext, slug: string, channelId: string): Promise<void> {
  await createPersonality(ctx, slug);
  await ctx.call('post', '/api/user/channel/activate', {
    channelId,
    personalitySlug: slug,
    guildId: GUILD_SNOWFLAKE,
  });
}

export const userResourceFixtures: Record<string, ConformanceEntry> = {
  // ---- Channel activation -------------------------------------------------

  activateChannel: {
    seed: async ctx => {
      await createPersonality(ctx, 'conf-channel-activate');
    },
    body: {
      channelId: CHANNEL_SNOWFLAKE,
      personalitySlug: 'conf-channel-activate',
      guildId: GUILD_SNOWFLAKE,
    },
  },

  deactivateChannel: {
    seed: async ctx => {
      await activateChannel(ctx, 'conf-channel-deactivate', '800000000000000011');
    },
    body: { channelId: '800000000000000011' },
  },

  listUserChannels: {
    seed: async ctx => {
      await activateChannel(ctx, 'conf-channel-list', '800000000000000012');
    },
  },

  getUserChannel: {
    seed: async ctx => {
      await activateChannel(ctx, 'conf-channel-get', '800000000000000013');
    },
    params: { channelId: '800000000000000013' },
  },

  updateChannelGuild: {
    seed: async ctx => {
      await activateChannel(ctx, 'conf-channel-guild', '800000000000000014');
    },
    body: { channelId: '800000000000000014', guildId: '800000000000000015' },
  },

  // ---- Channel config overrides -------------------------------------------

  getChannelConfigOverrides: {
    seed: async ctx => {
      await activateChannel(ctx, 'conf-channel-cfg-get', '800000000000000016');
      await ctx.call('patch', '/api/user/channel/800000000000000016/config-overrides', {
        maxMessages: 25,
      });
    },
    params: { channelId: '800000000000000016' },
  },

  updateChannelConfigOverrides: {
    seed: async ctx => {
      await activateChannel(ctx, 'conf-channel-cfg-update', '800000000000000017');
    },
    params: { channelId: '800000000000000017' },
    body: { maxMessages: 30 },
  },

  clearChannelConfigOverrides: {
    seed: async ctx => {
      await activateChannel(ctx, 'conf-channel-cfg-clear', '800000000000000018');
      await ctx.call('patch', '/api/user/channel/800000000000000018/config-overrides', {
        maxMessages: 25,
      });
    },
    params: { channelId: '800000000000000018' },
  },

  // ---- Usage ----------------------------------------------------------------

  getUserUsage: {
    // Zero-state read: no usage rows exist for the actor. The full envelope
    // (totals + empty breakdowns) still parses through UsageStatsSchema.
  },

  // ---- Conversation history -------------------------------------------------

  clearHistory: {
    seed: async ctx => {
      await createPersonality(ctx, 'conf-history-clear');
    },
    body: { personalitySlug: 'conf-history-clear' },
  },

  undoHistory: {
    seed: async ctx => {
      // Undo requires a restorable checkpoint, which only a prior clear
      // operation creates.
      await createPersonality(ctx, HISTORY_UNDO_SLUG);
      await ctx.call('post', '/api/user/history/clear', {
        personalitySlug: HISTORY_UNDO_SLUG,
      });
    },
    body: { personalitySlug: HISTORY_UNDO_SLUG },
  },

  getHistoryStats: {
    seed: async ctx => {
      await createPersonality(ctx, 'conf-history-stats');
    },
    query: { personalitySlug: 'conf-history-stats', channelId: CHANNEL_SNOWFLAKE },
  },

  listHistory: {
    // Empty-state read is fine: the output envelope (messages/total/hasMore)
    // parses through HistoryListResponseSchema with zero rows.
    seed: async ctx => {
      await createPersonality(ctx, 'conf-history-list');
    },
    query: { personalitySlug: 'conf-history-list', channelId: CHANNEL_SNOWFLAKE },
  },

  getHistoryRow: {
    // Same direct-insert precedent as getMessageReasoning: no user-audience
    // API path creates a history row, and the route reads one row by id under
    // the actor's persona. The persona scope is the actor's CURRENT default
    // persona read fresh (not SeedContext.actorPersonaId): setPersonaDefault
    // runs earlier in the same sequential harness run and permanently moves
    // users.default_persona_id — the same reason the memory/facts fixtures
    // re-read it. The seeded assistant turn maps through the route's resolver
    // to a HistoryRowSchema-valid payload (speakerName = the character's name).
    seed: async ctx => {
      const { id: personalityId } = await createPersonality(ctx, 'conf-history-row');
      const actor = await ctx.prisma.user.findUnique({
        where: { id: ctx.actorUserId },
        select: { defaultPersonaId: true },
      });
      if (actor?.defaultPersonaId === undefined || actor.defaultPersonaId === null) {
        throw new Error('conformance getHistoryRow seed: actor has no default persona');
      }
      await ctx.prisma.conversationHistory.create({
        data: {
          id: HISTORY_BROWSE_ROW_ID,
          channelId: CHANNEL_SNOWFLAKE,
          guildId: GUILD_SNOWFLAKE,
          personalityId,
          personaId: actor.defaultPersonaId,
          role: 'assistant',
          content: 'A conformance assistant turn to view.',
        },
      });
    },
    params: { rowId: HISTORY_BROWSE_ROW_ID },
    query: { personalitySlug: 'conf-history-row', channelId: CHANNEL_SNOWFLAKE },
  },

  hardDeleteHistory: {
    seed: async ctx => {
      await createPersonality(ctx, 'conf-history-hard-delete');
    },
    body: { personalitySlug: 'conf-history-hard-delete', channelId: CHANNEL_SNOWFLAKE },
  },

  getMessageReasoning: {
    // The route reads an assistant turn owned by the actor's persona, so the
    // row is inserted directly — no API path creates a history row (the write
    // is an internal, service-authenticated endpoint, not a user one).
    seed: async ctx => {
      const { id: personalityId } = await createPersonality(ctx, 'conf-history-reasoning');
      await ctx.prisma.conversationHistory.create({
        data: {
          id: REASONING_ROW_ID,
          channelId: CHANNEL_SNOWFLAKE,
          guildId: GUILD_SNOWFLAKE,
          personalityId,
          personaId: ctx.actorPersonaId,
          role: 'assistant',
          content: 'A conformance assistant turn.',
          discordMessageId: [REASONING_MESSAGE_ID],
          thinkingContent: 'Conformance reasoning trace.',
        },
      });
    },
    params: { messageId: REASONING_MESSAGE_ID },
  },

  getEditableMessage: {
    seed: async ctx => {
      const { id: personalityId } = await createPersonality(ctx, 'conf-history-editable');
      await ctx.prisma.conversationHistory.create({
        data: {
          id: EDITABLE_ROW_ID,
          channelId: CHANNEL_SNOWFLAKE,
          guildId: GUILD_SNOWFLAKE,
          personalityId,
          personaId: ctx.actorPersonaId,
          role: 'assistant',
          content: 'A conformance editable turn.',
          discordMessageId: [EDITABLE_MESSAGE_ID],
        },
      });
    },
    params: { messageId: EDITABLE_MESSAGE_ID },
  },

  checkEditAssistantMessage: {
    seed: async ctx => {
      const { id: personalityId } = await createPersonality(ctx, 'conf-history-edit-check');
      await ctx.prisma.conversationHistory.create({
        data: {
          id: EDIT_CHECK_ROW_ID,
          channelId: CHANNEL_SNOWFLAKE,
          guildId: GUILD_SNOWFLAKE,
          personalityId,
          personaId: ctx.actorPersonaId,
          role: 'assistant',
          content: 'A conformance assistant turn to check.',
          discordMessageId: [EDIT_CHECK_MESSAGE_ID],
        },
      });
    },
    params: { messageId: EDIT_CHECK_MESSAGE_ID },
    body: { content: 'Checked by the conformance harness.', rowId: EDIT_CHECK_ROW_ID },
  },

  editAssistantMessage: {
    seed: async ctx => {
      const { id: personalityId } = await createPersonality(ctx, 'conf-history-edit');
      await ctx.prisma.conversationHistory.create({
        data: {
          id: EDIT_ROW_ID,
          channelId: CHANNEL_SNOWFLAKE,
          guildId: GUILD_SNOWFLAKE,
          personalityId,
          personaId: ctx.actorPersonaId,
          role: 'assistant',
          content: 'A conformance assistant turn to edit.',
          discordMessageId: [EDIT_MESSAGE_ID],
        },
      });
    },
    params: { messageId: EDIT_MESSAGE_ID },
    body: {
      content: 'Edited by the conformance harness.',
      discordMessageIds: [EDIT_MESSAGE_ID],
      rowId: EDIT_ROW_ID,
    },
  },

  ttsRegenerate: {
    // Voice-DISABLED personality on purpose: the route's voice gate answers
    // `{ status: 'skipped' }` BEFORE enqueueing, so the replay never touches
    // the BullMQ wait (the harness's fake queue has no waitUntilFinished) and
    // the response still parses through TtsRegenerateResponseSchema. The
    // voice-ON path is covered by the route's unit/component tests.
    seed: async ctx => {
      const { id: personalityId } = await createPersonality(ctx, 'conf-history-tts-regen');
      await ctx.prisma.conversationHistory.create({
        data: {
          id: TTS_REGEN_ROW_ID,
          channelId: CHANNEL_SNOWFLAKE,
          guildId: GUILD_SNOWFLAKE,
          personalityId,
          personaId: ctx.actorPersonaId,
          role: 'assistant',
          content: 'A conformance assistant turn to re-voice.',
          discordMessageId: [TTS_REGEN_MESSAGE_ID],
        },
      });
    },
    body: { messageId: TTS_REGEN_MESSAGE_ID, channelId: CHANNEL_SNOWFLAKE },
  },

  checkRerollAssistantMessage: {
    seed: async ctx =>
      seedRerollableReply(
        ctx,
        'conf-history-reroll-check',
        REROLL_CHECK_ROW_ID,
        REROLL_CHECK_MESSAGE_ID
      ),
    params: { messageId: REROLL_CHECK_MESSAGE_ID },
    body: {},
  },

  rerollAssistantMessage: {
    seed: async ctx =>
      seedRerollableReply(ctx, 'conf-history-reroll', REROLL_ROW_ID, REROLL_MESSAGE_ID),
    params: { messageId: REROLL_MESSAGE_ID },
    body: {
      rowId: REROLL_ROW_ID,
      attemptId: 'conformance-attempt',
      jobId: 'conformance-job',
      content: 'Rerolled by the conformance harness.',
      discordMessageIds: [REROLL_MESSAGE_ID],
      newMemoryIds: [],
      newPendingIds: [],
    },
  },

  abortRerollAssistantMessage: {
    seed: async ctx =>
      seedRerollableReply(
        ctx,
        'conf-history-reroll-abort',
        REROLL_ABORT_ROW_ID,
        REROLL_ABORT_MESSAGE_ID
      ),
    params: { messageId: REROLL_ABORT_MESSAGE_ID },
    body: {
      rowId: REROLL_ABORT_ROW_ID,
      attemptId: 'conformance-abort-attempt',
      jobId: 'conformance-abort-job',
      newMemoryIds: [],
      newPendingIds: [],
      keepMemoryIds: [],
    },
  },

  // ---- NSFW verification ----------------------------------------------------

  getNsfwStatus: {},

  verifyNsfw: {},

  // ---- Wallet (BYOK) ---------------------------------------------------------

  listWalletKeys: {
    seed: async ctx => {
      await seedWalletKey(ctx, '4a110000-0000-4000-8000-000000000001', 'openrouter');
    },
  },

  setWalletKey: {
    skip: 'The set handler validates the key against the live provider before storing — no success path without a third-party API.',
  },

  setWalletKeyRouting: {
    seed: async ctx => {
      // (user, provider) is unique and listWalletKeys seeds the same openrouter
      // key for the shared harness user; seed only when it is not already there.
      const existing = await ctx.prisma.userApiKey.findFirst({
        where: { userId: ctx.actorUserId, provider: 'openrouter' },
        select: { id: true },
      });
      if (existing === null) {
        await seedWalletKey(ctx, '4a110000-0000-4000-8000-000000000003', 'openrouter');
      }
    },
    params: { provider: 'openrouter' },
    body: { optOut: true },
  },

  removeWalletKey: {
    seed: async ctx => {
      await seedWalletKey(ctx, '4a110000-0000-4000-8000-000000000002', 'elevenlabs');
    },
    params: { provider: 'elevenlabs' },
  },

  testWalletKey: {
    skip: 'Probes the provider auth endpoint over the network — no success path without a live third-party API.',
  },

  // ---- Voice resolution -------------------------------------------------------

  getVoiceResolution: {
    seed: async ctx => {
      const personality = await createPersonality(ctx, 'conf-voice-resolution');
      return { query: { personalityId: personality.id } };
    },
  },

  // ---- Voices (BYOK cloned voices) ---------------------------------------------

  listVoices: {
    skip: 'Requires a BYOK audio key and a live provider voices fetch — 404s without a key, network round-trip with one.',
  },

  listVoiceModels: {
    skip: 'Fetches the provider model catalog over the network — no success path without a live third-party API.',
  },

  clearVoices: {
    skip: 'Iterates voice deletions against the live provider — no success path without a third-party API.',
  },

  deleteVoice: {
    skip: 'Deletes a cloned voice on the third-party provider — no success path without a live external API.',
  },
};
