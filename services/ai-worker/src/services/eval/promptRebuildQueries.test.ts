import { describe, it, expect } from 'vitest';

import {
  hasNonOwnerUserRow,
  toParticipantInfoMap,
  toStructuredHistoryEntry,
  type HistoryDbRow,
  type PersonaDbRow,
} from './promptRebuildQueries.js';

describe('hasNonOwnerUserRow', () => {
  const OWNER_PERSONAS = new Set(['owner-p1', 'owner-p2']);

  it('returns false when every user row belongs to the owner (assistant rows may carry any persona)', () => {
    expect(
      hasNonOwnerUserRow(
        [
          { role: 'user', persona_id: 'owner-p1' },
          { role: 'assistant', persona_id: 'other-user-persona' },
          { role: 'User', persona_id: 'owner-p2' },
        ],
        OWNER_PERSONAS
      )
    ).toBe(false);
  });

  it('returns true when any user row belongs to a non-owner persona', () => {
    expect(
      hasNonOwnerUserRow(
        [
          { role: 'user', persona_id: 'owner-p1' },
          { role: 'user', persona_id: 'stranger-p1' },
        ],
        OWNER_PERSONAS
      )
    ).toBe(true);
  });
});

describe('toStructuredHistoryEntry', () => {
  it('maps DB row fields and prefers persona_preferred_name when set', () => {
    const row: HistoryDbRow = {
      id: 'row-1',
      channel_id: 'chan-1',
      guild_id: 'guild-1',
      role: 'user',
      content: 'hello',
      created_at: new Date('2026-07-15T12:00:00.000Z'),
      persona_id: 'p-1',
      personality_id: 'char-1',
      discord_message_id: ['123'],
      message_metadata: { source: 'discord' },
      token_count: 5,
      persona_name: 'Victoria',
      persona_preferred_name: 'Vee',
      personality_name: 'Lyra',
      personality_slug: 'lyra',
    };

    expect(toStructuredHistoryEntry(row)).toEqual({
      id: 'row-1',
      discordMessageId: ['123'],
      role: 'user',
      content: 'hello',
      createdAt: '2026-07-15T12:00:00.000Z',
      personaId: 'p-1',
      personaName: 'Vee',
      tokenCount: 5,
      messageMetadata: { source: 'discord' },
      personalityId: 'char-1',
      personalityName: 'Lyra',
    });
  });
});

describe('toParticipantInfoMap', () => {
  it('marks only the active persona and preserves pronouns/preferredName', () => {
    const map = toParticipantInfoMap(
      new Map<string, PersonaDbRow>([
        [
          'p-1',
          {
            id: 'p-1',
            name: 'Victoria',
            preferred_name: 'Vee',
            pronouns: 'she/her',
            content: 'Engineer',
          },
        ],
        [
          'p-2',
          {
            id: 'p-2',
            name: 'Sam',
            preferred_name: null,
            pronouns: null,
            content: 'Gardener',
          },
        ],
      ]),
      'p-1'
    );

    expect(map.get('p-1')).toEqual({
      personaId: 'p-1',
      personaName: 'Victoria',
      preferredName: 'Vee',
      pronouns: 'she/her',
      content: 'Engineer',
      isActive: true,
    });
    expect(map.get('p-2')).toEqual({
      personaId: 'p-2',
      personaName: 'Sam',
      preferredName: undefined,
      pronouns: undefined,
      content: 'Gardener',
      isActive: false,
    });
  });
});
