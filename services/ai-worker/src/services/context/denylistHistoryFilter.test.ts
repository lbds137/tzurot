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
  applyDenylistToExtended,
  applyDenylistToGroups,
  applyDenylistToHistory,
  resolveDeniedHistoryScope,
  withDeniedLiveMessageIds,
  withDeniedMessageIds,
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
  deniedMessageIds: new Set(['denied-m']),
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
    expect(result?.deniedMessageIds.size).toBe(0);
  });
});

describe('withDeniedMessageIds', () => {
  const rowWithIds = (content: string, personaId: string, ids?: string[]): ConversationMessage =>
    ({ ...msg(content, personaId), discordMessageId: ids }) as ConversationMessage;

  it('returns undefined for an undefined scope', () => {
    expect(withDeniedMessageIds(undefined, [rowWithIds('a', 'denied-p', ['m-1'])])).toBeUndefined();
  });

  it('collects the discord message ids of the denied persona rows only, without mutating the scope', () => {
    const base: DeniedHistoryScope = { ...scope, deniedMessageIds: new Set() };

    const out = withDeniedMessageIds(base, [
      rowWithIds('drop-1', 'denied-p', ['m-1', 'm-2']),
      rowWithIds('keep', 'ok', ['m-keep']),
      rowWithIds('drop-no-ids', 'denied-p'),
    ]);

    expect([...(out?.deniedMessageIds ?? [])]).toEqual(['m-1', 'm-2']);
    expect(out?.deniedPersonaIds).toBe(base.deniedPersonaIds);
    expect(base.deniedMessageIds.size).toBe(0);
  });

  it('keeps ids already on the scope and adds the new rows ids (union)', () => {
    const base: DeniedHistoryScope = { ...scope, deniedMessageIds: new Set(['old-m']) };

    const out = withDeniedMessageIds(base, [rowWithIds('drop', 'denied-p', ['new-m'])]);

    expect([...(out?.deniedMessageIds ?? [])].sort()).toEqual(['new-m', 'old-m']);
    expect([...base.deniedMessageIds]).toEqual(['old-m']);
  });

  it('collects nothing when the scope has no denied personas', () => {
    const base: DeniedHistoryScope = {
      ...scope,
      deniedPersonaIds: new Set(),
      deniedMessageIds: new Set(),
    };

    const out = withDeniedMessageIds(base, [rowWithIds('row', 'denied-p', ['m-1'])]);

    expect(out?.deniedMessageIds.size).toBe(0);
  });
});

describe('withDeniedLiveMessageIds', () => {
  const live = (content: string, ids?: string[]): ConversationMessage =>
    ({ ...msg(content, 'assistant'), discordMessageId: ids }) as ConversationMessage;
  const makeSource = (found: string[] = []) => ({
    getDeniedMessageIdsForLiveCopies: vi.fn().mockResolvedValue(found),
  });

  it('returns undefined and runs no lookup for an undefined scope', async () => {
    const dataSource = makeSource();

    await expect(
      withDeniedLiveMessageIds(undefined, dataSource, [live('a', ['m-1'])])
    ).resolves.toBeUndefined();
    expect(dataSource.getDeniedMessageIdsForLiveCopies).not.toHaveBeenCalled();
  });

  it('runs no lookup when no live message carries an id', async () => {
    const dataSource = makeSource();

    const out = await withDeniedLiveMessageIds(scope, dataSource, [live('a'), live('b', [])]);

    expect(out).toBe(scope);
    expect(dataSource.getDeniedMessageIdsForLiveCopies).not.toHaveBeenCalled();
  });

  it('runs no lookup when the scope has no denied personas', async () => {
    const dataSource = makeSource();
    const noPersonas: DeniedHistoryScope = { ...scope, deniedPersonaIds: new Set() };

    const out = await withDeniedLiveMessageIds(noPersonas, dataSource, [live('a', ['m-1'])]);

    expect(out).toBe(noPersonas);
    expect(dataSource.getDeniedMessageIdsForLiveCopies).not.toHaveBeenCalled();
  });

  it('looks up the live ids against the denied personas and unions the result with the existing ids', async () => {
    const dataSource = makeSource(['m-2']);
    const base: DeniedHistoryScope = { ...scope, deniedMessageIds: new Set(['denied-m']) };

    const out = await withDeniedLiveMessageIds(base, dataSource, [
      live('a', ['m-1']),
      live('no-id'),
      live('b', ['m-2', 'm-1']),
    ]);

    expect(dataSource.getDeniedMessageIdsForLiveCopies).toHaveBeenCalledWith(
      ['m-1', 'm-2'],
      ['denied-p']
    );
    expect([...(out?.deniedMessageIds ?? [])].sort()).toEqual(['denied-m', 'm-2']);
  });

  it('never mutates the input scope', async () => {
    const dataSource = makeSource(['m-2']);
    const base: DeniedHistoryScope = { ...scope, deniedMessageIds: new Set(['denied-m']) };

    const out = await withDeniedLiveMessageIds(base, dataSource, [live('a', ['m-2'])]);

    expect(out).not.toBe(base);
    expect([...base.deniedMessageIds]).toEqual(['denied-m']);
  });
});

describe('applyDenylistToExtended', () => {
  const live = (content: string, personaId: string, ids?: string[]): ConversationMessage =>
    ({ ...msg(content, personaId), discordMessageId: ids }) as ConversationMessage;

  it('returns the input untouched without a scope', () => {
    const rows = [live('a', 'denied-p')];

    expect(applyDenylistToExtended(rows, undefined)).toBe(rows);
  });

  it('drops a message owned by a denied persona', () => {
    const rows = [live('keep', 'ok', ['m-1']), live('drop', 'denied-p', ['m-2'])];

    expect(applyDenylistToExtended(rows, scope).map(r => r.content)).toEqual(['keep']);
  });

  it('drops a live copy whose discord message id belongs to a dropped stored row', () => {
    const rows = [
      live('keep', 'ok', ['m-1']),
      live('assistant-copy', 'assistant', ['x', 'denied-m']),
    ];

    expect(applyDenylistToExtended(rows, scope).map(r => r.content)).toEqual(['keep']);
  });

  it('keeps messages with no ids and no denied persona, and never mutates its input', () => {
    const rows = [live('keep', 'ok'), live('drop', 'denied-p')];
    const snapshot = JSON.stringify(rows);

    const out = applyDenylistToExtended(rows, scope);

    expect(out.map(r => r.content)).toEqual(['keep']);
    expect(JSON.stringify(rows)).toBe(snapshot);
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
