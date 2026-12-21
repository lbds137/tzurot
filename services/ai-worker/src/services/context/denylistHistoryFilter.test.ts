import { describe, it, expect, vi } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import type {
  ConversationMessage,
  CrossChannelHistoryGroup,
} from '@tzurot/common-types/types/conversationMessage';
import type { StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import {
  HIDDEN_REFERENCE_CONTENT,
  toHiddenStoredReference,
} from '@tzurot/common-types/utils/hiddenReference';
import {
  applyDenylistToGroups,
  applyDenylistToHistory,
  resolveDeniedHistoryScope,
  type DeniedHistoryScope,
} from './denylistHistoryFilter.js';

function ref(authorDiscordId: string | undefined, content: string): StoredReferencedMessage {
  return {
    discordMessageId: `m-${content}`,
    authorUsername: 'u',
    authorDisplayName: 'U',
    content,
    timestamp: '2026-06-01T00:00:00.000Z',
    locationContext: '<location/>',
    ...(authorDiscordId === undefined ? {} : { authorDiscordId }),
  };
}

function msg(
  content: string,
  personaId: string,
  refs?: StoredReferencedMessage[]
): ConversationMessage {
  return {
    id: content,
    role: MessageRole.User,
    content,
    personaId,
    createdAt: new Date('2026-06-01T00:00:00Z'),
    ...(refs === undefined ? {} : { messageMetadata: { referencedMessages: refs } }),
  } as ConversationMessage;
}

const scope: DeniedHistoryScope = {
  deniedDiscordIds: new Set(['denied-d']),
  deniedPersonaIds: new Set(['denied-p']),
};

describe('resolveDeniedHistoryScope', () => {
  it('returns undefined and runs no query for an absent or empty list', async () => {
    const getPersonaIdsOwnedByDiscordIds = vi.fn();

    await expect(
      resolveDeniedHistoryScope({ getPersonaIdsOwnedByDiscordIds }, undefined)
    ).resolves.toBeUndefined();
    await expect(
      resolveDeniedHistoryScope({ getPersonaIdsOwnedByDiscordIds }, [])
    ).resolves.toBeUndefined();
    expect(getPersonaIdsOwnedByDiscordIds).not.toHaveBeenCalled();
  });

  it('resolves the ids through the data source and keeps both sets', async () => {
    const getPersonaIdsOwnedByDiscordIds = vi.fn().mockResolvedValue(['p-1', 'p-2']);

    const result = await resolveDeniedHistoryScope({ getPersonaIdsOwnedByDiscordIds }, [
      'd-1',
      'd-1',
    ]);

    expect(getPersonaIdsOwnedByDiscordIds).toHaveBeenCalledWith(['d-1']);
    expect([...(result?.deniedDiscordIds ?? [])]).toEqual(['d-1']);
    expect([...(result?.deniedPersonaIds ?? [])]).toEqual(['p-1', 'p-2']);
  });
});

describe('applyDenylistToHistory', () => {
  it('returns the input untouched without a scope', () => {
    const rows = [msg('a', 'denied-p')];

    expect(applyDenylistToHistory(rows, undefined)).toBe(rows);
  });

  it('drops rows owned by a denied persona', () => {
    const rows = [msg('keep-1', 'ok'), msg('drop', 'denied-p'), msg('keep-2', 'ok')];

    expect(applyDenylistToHistory(rows, scope).map(r => r.content)).toEqual(['keep-1', 'keep-2']);
  });

  it('hides denied authors’ stored references, keeps others and unmatchable authors', () => {
    const denied = ref('denied-d', 'secret');
    const other = ref('other-d', 'fine');
    const unknown = ref(undefined, 'forwarded');
    const rows = [msg('carrier', 'ok', [denied, other, unknown])];

    const [out] = applyDenylistToHistory(rows, scope);

    expect(out.messageMetadata?.referencedMessages).toEqual([
      toHiddenStoredReference(denied),
      other,
      unknown,
    ]);
    expect(out.messageMetadata?.referencedMessages?.[0].content).toBe(HIDDEN_REFERENCE_CONTENT);
  });

  it('never mutates its input', () => {
    const denied = ref('denied-d', 'secret');
    const row = msg('carrier', 'ok', [denied]);
    const snapshot = JSON.stringify(row);

    applyDenylistToHistory([row], scope);

    expect(JSON.stringify(row)).toBe(snapshot);
  });

  it('returns the same row object when nothing on it is denied', () => {
    const row = msg('carrier', 'ok', [ref('other-d', 'fine')]);

    expect(applyDenylistToHistory([row], scope)[0]).toBe(row);
  });
});

describe('applyDenylistToGroups', () => {
  const group = (messages: ConversationMessage[]): CrossChannelHistoryGroup => ({
    channelId: 'c-1',
    guildId: 'g-1',
    messages,
  });

  it('returns the groups untouched without a scope', () => {
    const groups = [group([msg('a', 'denied-p')])];

    expect(applyDenylistToGroups(groups, undefined)).toBe(groups);
  });

  it('applies the row drop and reference redaction inside each group', () => {
    const groups = [
      group([msg('drop', 'denied-p'), msg('carrier', 'ok', [ref('denied-d', 'secret')])]),
    ];

    const [out] = applyDenylistToGroups(groups, scope);

    expect(out.channelId).toBe('c-1');
    expect(out.messages.map(m => m.content)).toEqual(['carrier']);
    expect(out.messages[0].messageMetadata?.referencedMessages?.[0].content).toBe(
      HIDDEN_REFERENCE_CONTENT
    );
  });
});
