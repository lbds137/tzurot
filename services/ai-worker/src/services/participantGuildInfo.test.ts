import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { getGuildMemberInfos } from '@tzurot/common-types/services/guildMemberInfoStore';
import type { ParticipantInfo } from './ConversationalRAGTypes.js';
import { applyStoredGuildInfo } from './participantGuildInfo.js';

vi.mock('@tzurot/common-types/services/guildMemberInfoStore', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@tzurot/common-types/services/guildMemberInfoStore')>();
  return {
    isEmptyGuildInfo: actual.isEmptyGuildInfo,
    getGuildMemberInfos: vi.fn(),
  };
});

const GUILD = 'guild-1';
const prisma = {} as PrismaClient;

function info(personaId: string, overrides: Partial<ParticipantInfo> = {}): ParticipantInfo {
  return {
    personaName: `name-${personaId}`,
    content: '',
    isActive: false,
    personaId,
    ...overrides,
  };
}

describe('applyStoredGuildInfo', () => {
  beforeEach(() => {
    vi.mocked(getGuildMemberInfos).mockReset();
  });

  it('does nothing and queries nothing when there is no guild id', async () => {
    const map = new Map([['p1', info('p1')]]);
    await applyStoredGuildInfo(prisma, map, new Map([['p1', 'o1']]), undefined);
    await applyStoredGuildInfo(prisma, map, new Map([['p1', 'o1']]), '');

    expect(getGuildMemberInfos).not.toHaveBeenCalled();
    expect(map.get('p1')?.guildInfo).toBeUndefined();
  });

  it('queries nothing when every participant already has guild info', async () => {
    const map = new Map([['p1', info('p1', { guildInfo: { roles: ['Mod'] } })]]);
    await applyStoredGuildInfo(prisma, map, new Map([['p1', 'o1']]), GUILD);

    expect(getGuildMemberInfos).not.toHaveBeenCalled();
  });

  it('treats an empty observation as unobserved and fills it from the store', async () => {
    const map = new Map([['p1', info('p1', { guildInfo: { roles: [] } })]]);
    vi.mocked(getGuildMemberInfos).mockResolvedValue(new Map([['o1', { roles: ['Stored'] }]]));
    await applyStoredGuildInfo(prisma, map, new Map([['p1', 'o1']]), GUILD);

    expect(map.get('p1')?.guildInfo).toEqual({ roles: ['Stored'] });
  });

  it('passes the guild id and only the owner ids of unobserved participants across the store seam', async () => {
    const map = new Map([
      ['p1', info('p1')],
      ['p2', info('p2', { guildInfo: { roles: ['Mod'] } })],
      ['p3', info('p3')],
    ]);
    vi.mocked(getGuildMemberInfos).mockResolvedValue(new Map());
    await applyStoredGuildInfo(
      prisma,
      map,
      new Map([
        ['p1', 'o1'],
        ['p2', 'o2'],
        ['p3', 'o3'],
      ]),
      GUILD
    );

    expect(getGuildMemberInfos).toHaveBeenCalledWith(prisma, GUILD, ['o1', 'o3']);
  });

  it('never fills a nearby-only participant from the store', async () => {
    const map = new Map([['p1', info('p1', { nearbyOnly: true })]]);
    await applyStoredGuildInfo(prisma, map, new Map([['p1', 'o1']]), GUILD);

    expect(getGuildMemberInfos).not.toHaveBeenCalled();
    expect(map.get('p1')?.guildInfo).toBeUndefined();
  });

  it('leaves a participant with no owner unfilled and passes no owner ids to the store', async () => {
    const map = new Map([['p1', info('p1')]]);
    vi.mocked(getGuildMemberInfos).mockResolvedValue(new Map());
    await applyStoredGuildInfo(prisma, map, new Map(), GUILD);

    expect(getGuildMemberInfos).toHaveBeenCalledWith(prisma, GUILD, []);
    expect(map.get('p1')?.guildInfo).toBeUndefined();
  });

  it('leaves the entry unchanged when the store holds nothing for the guild', async () => {
    const map = new Map([['p1', info('p1')]]);
    vi.mocked(getGuildMemberInfos).mockResolvedValue(new Map());
    await applyStoredGuildInfo(prisma, map, new Map([['p1', 'o1']]), GUILD);

    expect(map.get('p1')).toEqual(info('p1'));
  });

  it('leaves an unobserved participant unfilled when the store has no row for their owner', async () => {
    const map = new Map([['p1', info('p1')]]);
    vi.mocked(getGuildMemberInfos).mockResolvedValue(new Map([['other', { roles: ['X'] }]]));
    await applyStoredGuildInfo(prisma, map, new Map([['p1', 'o1']]), GUILD);

    expect(map.get('p1')?.guildInfo).toBeUndefined();
  });
});
