/**
 * Tests for attachOwnerTimezones — the batched participant-timezone read.
 *
 * MemoryRetriever.test.ts carries the wiring seam (roster loop → attachment);
 * these cover the module's own branches directly.
 */

import { describe, it, expect, vi } from 'vitest';
import { attachOwnerTimezones } from './participantTimezones.js';
import type { ParticipantInfo } from './ConversationalRAGTypes.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

function info(personaId: string): ParticipantInfo {
  return { personaName: 'User', content: 'content', isActive: false, personaId };
}

describe('attachOwnerTimezones', () => {
  it('reads every distinct owner id in one bounded query and attaches the fetched zone', async () => {
    const findMany = vi.fn().mockResolvedValue([
      { id: 'owner-1', timezone: 'Europe/Lisbon' },
      { id: 'owner-2', timezone: 'America/New_York' },
    ]);
    const personaMap = new Map<string, ParticipantInfo>([
      ['persona-1', info('persona-1')],
      ['persona-2', info('persona-2')],
    ]);
    const owners = new Map<string, string | undefined>([
      ['persona-1', 'owner-1'],
      ['persona-2', 'owner-2'],
    ]);

    await attachOwnerTimezones(personaMap, owners, {
      user: { findMany },
    } as unknown as PrismaClient);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ['owner-1', 'owner-2'] } },
      select: { id: true, timezone: true },
      take: 2,
    });
    expect(personaMap.get('persona-1')?.timezone).toBe('Europe/Lisbon');
    expect(personaMap.get('persona-2')?.timezone).toBe('America/New_York');
  });

  it('maps DB null to undefined AT THE SOURCE — never set crosses as absent', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'owner-1', timezone: null }]);
    const personaMap = new Map<string, ParticipantInfo>([['persona-1', info('persona-1')]]);

    await attachOwnerTimezones(personaMap, new Map([['persona-1', 'owner-1']]), {
      user: { findMany },
    } as unknown as PrismaClient);

    expect(personaMap.get('persona-1')?.timezone).toBeUndefined();
    expect('timezone' in (personaMap.get('persona-1') as object)).toBe(false);
  });

  it('skips the query when no participant resolves an owner id', async () => {
    const findMany = vi.fn();
    const personaMap = new Map<string, ParticipantInfo>([['persona-1', info('persona-1')]]);

    await attachOwnerTimezones(personaMap, new Map([['persona-1', undefined]]), {
      user: { findMany },
    } as unknown as PrismaClient);

    expect(findMany).not.toHaveBeenCalled();
    expect(personaMap.get('persona-1')?.timezone).toBeUndefined();
  });

  it('leaves an entry untouched when its owner has no user row', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'owner-2', timezone: 'Europe/Lisbon' }]);
    const personaMap = new Map<string, ParticipantInfo>([
      ['persona-1', info('persona-1')],
      ['persona-2', info('persona-2')],
    ]);

    await attachOwnerTimezones(
      personaMap,
      new Map([
        ['persona-1', 'owner-gone'],
        ['persona-2', 'owner-2'],
      ]),
      { user: { findMany } } as unknown as PrismaClient
    );

    expect(personaMap.get('persona-1')?.timezone).toBeUndefined();
    expect(personaMap.get('persona-2')?.timezone).toBe('Europe/Lisbon');
  });

  it('gives both personas of one human the same owner timezone', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'owner-1', timezone: 'Europe/Lisbon' }]);
    const personaMap = new Map<string, ParticipantInfo>([
      ['persona-1', info('persona-1')],
      ['persona-2', info('persona-2')],
    ]);
    const owners = new Map<string, string | undefined>([
      ['persona-1', 'owner-1'],
      ['persona-2', 'owner-1'],
    ]);

    await attachOwnerTimezones(personaMap, owners, {
      user: { findMany },
    } as unknown as PrismaClient);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['owner-1'] } } })
    );
    expect(personaMap.get('persona-1')?.timezone).toBe('Europe/Lisbon');
    expect(personaMap.get('persona-2')?.timezone).toBe('Europe/Lisbon');
  });
});
