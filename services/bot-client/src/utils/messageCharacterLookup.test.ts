/**
 * Tests for messageCharacterLookup (character + sticky-incognito resolution
 * for message context-menu actions).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChannelType, type MessageContextMenuCommandInteraction } from 'discord.js';
import { InfraError } from '@tzurot/clients';
import { CATALOG } from '../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../ux/catalog/classify.js';
import { renderSpec } from '../ux/render/render.js';
import type { lookupPersonalityFromMessage } from './gatewayServiceCalls.js';
import {
  CHARACTER_UNAVAILABLE_MESSAGE,
  HISTORY_UNAVAILABLE_MESSAGE,
  NOT_A_CHARACTER_MESSAGE,
  TOO_OLD_MESSAGE,
  footerIsIncognito,
  resolveMessageCharacter,
  resolveMessageCharacterOrReply,
} from './messageCharacterLookup.js';
import { ANONYMOUS_FOOTER_TAG_CUTOFF_MS } from './sweptReplyIncognito.js';

type LookupRow = NonNullable<Awaited<ReturnType<typeof lookupPersonalityFromMessage>>>;

const lookupMock = vi.hoisted(() => vi.fn());
vi.mock('./gatewayServiceCalls.js', () => ({
  lookupPersonalityFromMessage: lookupMock,
}));

const loadPersonalityStrictMock = vi.hoisted(() => vi.fn());
vi.mock('../services/serviceRegistry.js', () => ({
  getPersonalityLoader: () => ({ loadPersonalityStrict: loadPersonalityStrictMock }),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('footerIsIncognito', () => {
  it('returns true when the message content carries the incognito footer line', () => {
    const content = `Hello there!\n-# 👻 Incognito Mode • Memories not being saved`;
    expect(footerIsIncognito(content)).toBe(true);
    // Second consecutive call pins that /g lastIndex state is not shared.
    expect(footerIsIncognito(content)).toBe(true);
  });

  it.each([
    [
      'bare-link compact model line',
      '-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>) · 🌱 👻',
    ],
    [
      'bare-link words model line',
      '-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>) · incognito',
    ],
    [
      'bare-link :free model line',
      '-# [google/gemma-3-27b:free](<https://openrouter.ai/google/gemma-3-27b:free>) · 🆓 👻',
    ],
    ['legacy compact model line', '-# Model: [claude-haiku-4.5](<https://x.example/m>) · 🌱 👻'],
    ['legacy words model line', '-# Model: [claude-haiku-4.5](<https://x.example/m>) · incognito'],
    ['mode-only line', '-# Mode: 👻'],
  ])('returns true for the incognito tag on a %s', (_label, footer) => {
    expect(footerIsIncognito(`Hello there!\n${footer}`)).toBe(true);
  });

  it.each(['-# Mode: 🫥', '-# Mode: stranger', '-# Mode: 🤫', '-# Mode: off-record'])(
    'returns true for the other no-trace modes: %s',
    footer => {
      expect(footerIsIncognito(`Hello there!\n${footer}`)).toBe(true);
    }
  );

  it('returns false for a current footer without the incognito tag', () => {
    expect(footerIsIncognito('Hello there!\n-# Mode: 🌱 📍')).toBe(false);
  });

  it('returns false when the message content has no incognito footer', () => {
    expect(footerIsIncognito('Hello there!\n-# 🌱 Fresh Mode • Memories not being used')).toBe(
      false
    );
  });
});

describe('resolveMessageCharacter', () => {
  it('returns null when the gateway lookup finds no row (404)', async () => {
    lookupMock.mockResolvedValue(null);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: 'User message',
    });

    expect(result).toBeNull();
    expect(lookupMock).toHaveBeenCalledWith('123456789012345678');
  });

  it('returns null when the lookup row has no personalitySlug', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: undefined,
      role: 'assistant',
      incognito: true,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: 'Reply',
    });

    expect(result).toBeNull();
  });

  it('returns null when the lookup row is a user message (non-assistant role)', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'user',
      incognito: false,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: 'User question',
    });

    expect(result).toBeNull();
  });

  it('uses row.incognito=true from the DB when present (even without footer)', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: true,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: 'Reply without footer',
    });

    expect(result).toEqual({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      incognito: true,
    });
  });

  it('row.incognito null + footer present → true (fallback to rendered footer)', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: null,
      triggerMemoryExists: true,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: `Legacy reply\n-# 👻 Incognito Mode • Memories not being saved`,
    });

    expect(result).toEqual({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      incognito: true,
    });
  });

  it('row.incognito null + off-record footer → true', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: null,
      triggerMemoryExists: true,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: `Reply\n-# Mode: 🤫`,
    });

    expect(result?.incognito).toBe(true);
  });

  it('row.incognito false + footer present → false (DB wins over message content)', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: false,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: `Quoted footer\n-# 👻 Incognito Mode • Memories not being saved`,
    });

    expect(result).toEqual({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      incognito: false,
    });
  });

  it('legacy row, no footer, trigger memory exists → false (forwards includeIncognitoEvidence when needIncognito: true)', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: null,
      triggerMemoryExists: true,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter(
      {
        id: '123456789012345678',
        content: 'Legacy non-incognito reply',
      },
      { needIncognito: true }
    );

    expect(lookupMock).toHaveBeenCalledWith('123456789012345678', {
      includeIncognitoEvidence: true,
    });
    expect(result).toEqual({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      incognito: false,
    });
  });

  it('legacy, no footer, no memory (triggerMemoryExists=false) → true (fails toward privacy)', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: null,
      triggerMemoryExists: false,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: 'Non-final chunk of legacy incognito reply',
    });

    expect(result).toEqual({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      incognito: true,
    });
  });

  it('legacy, no footer, triggerMemoryExists absent → true (fails toward privacy)', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: null,
    } satisfies LookupRow);

    const result = await resolveMessageCharacter({
      id: '123456789012345678',
      content: 'Legacy reply without trigger memory signal',
    });

    expect(result).toEqual({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      incognito: true,
    });
  });
});

describe('resolveMessageCharacterOrReply', () => {
  it('returns the resolved character without calling editReply on a valid assistant message', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: false,
    } satisfies LookupRow);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      targetMessage: { id: '123456789012345678', content: 'Hello' },
      editReply,
    } as unknown as MessageContextMenuCommandInteraction;

    const result = await resolveMessageCharacterOrReply(interaction);

    expect(result).toEqual({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      incognito: false,
    });
    expect(editReply).not.toHaveBeenCalled();
  });

  it('edits the deferred reply with the exact validation error and returns null when resolution fails', async () => {
    lookupMock.mockResolvedValue(null);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      targetMessage: { id: '123456789012345678', content: 'Not a character message' },
      editReply,
    } as unknown as MessageContextMenuCommandInteraction;

    const result = await resolveMessageCharacterOrReply(interaction);

    expect(result).toBeNull();
    expect(editReply).toHaveBeenCalledTimes(1);
    expect(editReply).toHaveBeenCalledWith({
      content: renderSpec(CATALOG.error.validation(NOT_A_CHARACTER_MESSAGE)),
    });
  });

  describe('swept-row fallback (DB lookup returns null)', () => {
    const POST_CUTOFF_MS = ANONYMOUS_FOOTER_TAG_CUTOFF_MS + 86_400_000;
    const COMPACT_MODEL_FOOTER =
      '-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>)';

    function makeSweptInteraction(overrides: {
      id?: string;
      content?: string;
      createdTimestamp?: number;
      webhookId?: string | null;
      applicationId?: string | null;
      author?: { id?: string; username?: string };
      isDM?: boolean;
      channel?: unknown;
      user?: { id?: string } | null;
      client?: { user?: { id?: string; tag?: string } | null } | null;
    }): {
      interaction: MessageContextMenuCommandInteraction;
      editReply: ReturnType<typeof vi.fn>;
    } {
      const editReply = vi.fn().mockResolvedValue(undefined);
      const isDM = overrides.isDM ?? false;
      const interaction = {
        user: overrides.user !== undefined ? overrides.user : { id: 'user-42' },
        guildId: isDM ? null : 'guild-1',
        channel:
          overrides.channel !== undefined
            ? overrides.channel
            : { id: 'chan-1', type: isDM ? ChannelType.DM : ChannelType.GuildText },
        client:
          overrides.client !== undefined
            ? overrides.client
            : { user: { id: 'bot-1', tag: 'TestBot' } },
        targetMessage: {
          id: overrides.id ?? '123456789012345678',
          content: overrides.content ?? `Swept reply\n${COMPACT_MODEL_FOOTER}`,
          createdTimestamp: overrides.createdTimestamp ?? POST_CUTOFF_MS,
          webhookId: overrides.webhookId !== undefined ? overrides.webhookId : isDM ? null : 'wh-1',
          applicationId:
            overrides.applicationId !== undefined ? overrides.applicationId : isDM ? null : 'bot-1',
          author:
            overrides.author ??
            (isDM
              ? { id: 'bot-1', username: 'TestBot' }
              : { id: 'wh-author', username: 'SampleChar · TestBot' }),
        },
        editReply,
      } as unknown as MessageContextMenuCommandInteraction;
      return { interaction, editReply };
    }

    it('resolves a swept guild webhook reply via loadPersonalityStrict and infers incognito=false from post-cutoff footer', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-99',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });
      const { interaction, editReply } = makeSweptInteraction({});

      const result = await resolveMessageCharacterOrReply(interaction, { needIncognito: true });

      expect(loadPersonalityStrictMock).toHaveBeenCalledWith('SampleChar', 'user-42');
      expect(result).toEqual({
        personalityId: 'pers-99',
        personalityName: 'SampleChar',
        personalitySlug: 'sample-char',
        incognito: false,
      });
      expect(editReply).not.toHaveBeenCalled();
    });

    it('resolves a swept DM bot reply via **Name:** prefix and loadPersonalityStrict', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-99',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });
      const { interaction, editReply } = makeSweptInteraction({
        isDM: true,
        content: `**SampleChar:** Swept DM reply\n${COMPACT_MODEL_FOOTER}`,
      });

      const result = await resolveMessageCharacterOrReply(interaction, { needIncognito: true });

      expect(loadPersonalityStrictMock).toHaveBeenCalledWith('SampleChar', 'user-42');
      expect(result).toEqual({
        personalityId: 'pers-99',
        personalityName: 'SampleChar',
        personalitySlug: 'sample-char',
        incognito: false,
      });
      expect(editReply).not.toHaveBeenCalled();
    });

    it('replies with CHARACTER_UNAVAILABLE_MESSAGE when loadPersonalityStrict returns null', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue(null);
      const { interaction, editReply } = makeSweptInteraction({});

      const result = await resolveMessageCharacterOrReply(interaction, { needIncognito: true });

      expect(result).toBeNull();
      expect(loadPersonalityStrictMock).toHaveBeenCalledWith('SampleChar', 'user-42');
      expect(editReply).toHaveBeenCalledWith({
        content: renderSpec(CATALOG.error.validation(CHARACTER_UNAVAILABLE_MESSAGE)),
      });
    });

    it('replies with CHARACTER_UNAVAILABLE_MESSAGE when own-bot webhook lacks a parseable suffix', async () => {
      lookupMock.mockResolvedValue(null);
      const { interaction, editReply } = makeSweptInteraction({
        author: { id: 'wh-author', username: 'RenamedWithoutSuffix' },
      });

      const result = await resolveMessageCharacterOrReply(interaction, { needIncognito: true });

      expect(result).toBeNull();
      expect(loadPersonalityStrictMock).not.toHaveBeenCalled();
      expect(editReply).toHaveBeenCalledWith({
        content: renderSpec(CATALOG.error.validation(CHARACTER_UNAVAILABLE_MESSAGE)),
      });
    });

    it('surfaces a classified gateway failure when loadPersonalityStrict throws', async () => {
      lookupMock.mockResolvedValue(null);
      const infraError = new InfraError({
        ok: false,
        kind: 'timeout',
        status: 0,
        error: 'gateway timed out',
      });
      loadPersonalityStrictMock.mockRejectedValue(infraError);
      const { interaction, editReply } = makeSweptInteraction({});

      const result = await resolveMessageCharacterOrReply(interaction, { needIncognito: true });

      expect(result).toBeNull();
      expect(editReply).toHaveBeenCalledWith({
        content: renderSpec(classifyGatewayFailure(infraError, 'character', { operation: 'read' })),
      });
    });

    it('scans multi-chunk continuation via interaction.channel.messages.fetch on a footerless swept reply', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-99',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });

      const normalChunk1 = {
        id: '1001',
        content: `Part two\n${COMPACT_MODEL_FOOTER}`,
        createdTimestamp: POST_CUTOFF_MS + 1_000,
        webhookId: 'wh-1',
        applicationId: 'bot-1',
        author: { id: 'wh-author', username: 'SampleChar · TestBot' },
      };
      const fetchNormal = vi.fn().mockResolvedValue(new Map([['1001', normalChunk1]]));
      const { interaction: normalInteraction } = makeSweptInteraction({
        id: '1000',
        content: 'Part one without footer',
        channel: { id: 'chan-1', type: ChannelType.GuildText, messages: { fetch: fetchNormal } },
      });

      const normalResult = await resolveMessageCharacterOrReply(normalInteraction, {
        needIncognito: true,
      });

      expect(fetchNormal).toHaveBeenCalledWith({ after: '1000', limit: 19 });
      expect(normalResult?.incognito).toBe(false);

      const incognitoChunk1 = {
        id: '2001',
        content: `Part two\n${COMPACT_MODEL_FOOTER} · 👻`,
        createdTimestamp: POST_CUTOFF_MS + 1_000,
        webhookId: 'wh-1',
        applicationId: 'bot-1',
        author: { id: 'wh-author', username: 'SampleChar · TestBot' },
      };
      const fetchIncognito = vi.fn().mockResolvedValue(new Map([['2001', incognitoChunk1]]));
      const { interaction: incognitoInteraction } = makeSweptInteraction({
        id: '2000',
        content: 'Part one without footer',
        channel: { id: 'chan-1', type: ChannelType.GuildText, messages: { fetch: fetchIncognito } },
      });

      const incognitoResult = await resolveMessageCharacterOrReply(incognitoInteraction, {
        needIncognito: true,
      });

      expect(fetchIncognito).toHaveBeenCalledWith({ after: '2000', limit: 19 });
      expect(incognitoResult?.incognito).toBe(true);
    });

    it('derives isDM from guildId === null when interaction.channel is null (uncached DM)', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-99',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });
      const { interaction, editReply } = makeSweptInteraction({
        isDM: true,
        channel: null,
        content: `**SampleChar:** Swept uncached DM reply\n${COMPACT_MODEL_FOOTER}`,
      });

      const result = await resolveMessageCharacterOrReply(interaction, { needIncognito: true });

      expect(loadPersonalityStrictMock).toHaveBeenCalledWith('SampleChar', 'user-42');
      expect(result).toEqual({
        personalityId: 'pers-99',
        personalityName: 'SampleChar',
        personalitySlug: 'sample-char',
        incognito: false,
      });
      expect(editReply).not.toHaveBeenCalled();
    });

    it.each([
      ['empty userId', { user: { id: '' } }],
      ['empty clientUserId', { client: { user: { id: '', tag: 'TestBot' } } }],
    ])(
      'returns NOT_A_CHARACTER_MESSAGE without calling loadPersonalityStrict on a swept reply with %s',
      async (_label, overrides) => {
        lookupMock.mockResolvedValue(null);
        const { interaction, editReply } = makeSweptInteraction(overrides);

        const result = await resolveMessageCharacterOrReply(interaction, { needIncognito: true });

        expect(result).toBeNull();
        expect(loadPersonalityStrictMock).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith({
          content: renderSpec(CATALOG.error.validation(NOT_A_CHARACTER_MESSAGE)),
        });
      }
    );

    describe('allowFallback=false refusal messages', () => {
      beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('replies with generic TOO_OLD_MESSAGE when allowFallback=false on a >30d character reply', async () => {
        lookupMock.mockResolvedValue(null);
        const { interaction, editReply } = makeSweptInteraction({
          createdTimestamp: Date.now() - 35 * 86_400_000,
        });

        const result = await resolveMessageCharacterOrReply(interaction, {
          needIncognito: true,
          allowFallback: false,
        });

        expect(result).toBeNull();
        expect(loadPersonalityStrictMock).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith({
          content: renderSpec(CATALOG.error.validation(TOO_OLD_MESSAGE)),
        });
      });

      it('replies with generic HISTORY_UNAVAILABLE_MESSAGE when allowFallback=false on a <30d character reply', async () => {
        lookupMock.mockResolvedValue(null);
        const { interaction, editReply } = makeSweptInteraction({
          createdTimestamp: Date.now() - 5 * 86_400_000,
        });

        const result = await resolveMessageCharacterOrReply(interaction, {
          needIncognito: true,
          allowFallback: false,
        });

        expect(result).toBeNull();
        expect(loadPersonalityStrictMock).not.toHaveBeenCalled();
        expect(editReply).toHaveBeenCalledWith({
          content: renderSpec(CATALOG.error.validation(HISTORY_UNAVAILABLE_MESSAGE)),
        });
      });

      it('uses caller-provided refusalMessages overrides when supplied', async () => {
        lookupMock.mockResolvedValue(null);
        const customTooOld = 'Custom too-old refusal.';
        const customUnavailable = 'Custom history-unavailable refusal.';

        const { interaction: oldInteraction, editReply: oldEditReply } = makeSweptInteraction({
          createdTimestamp: Date.now() - 35 * 86_400_000,
        });
        await resolveMessageCharacterOrReply(oldInteraction, {
          needIncognito: true,
          allowFallback: false,
          refusalMessages: { 'too-old': customTooOld, 'history-unavailable': customUnavailable },
        });
        expect(oldEditReply).toHaveBeenCalledWith({
          content: renderSpec(CATALOG.error.validation(customTooOld)),
        });

        const { interaction: recentInteraction, editReply: recentEditReply } = makeSweptInteraction(
          {
            createdTimestamp: Date.now() - 5 * 86_400_000,
          }
        );
        await resolveMessageCharacterOrReply(recentInteraction, {
          needIncognito: true,
          allowFallback: false,
          refusalMessages: { 'too-old': customTooOld, 'history-unavailable': customUnavailable },
        });
        expect(recentEditReply).toHaveBeenCalledWith({
          content: renderSpec(CATALOG.error.validation(customUnavailable)),
        });
      });
    });
  });
});
