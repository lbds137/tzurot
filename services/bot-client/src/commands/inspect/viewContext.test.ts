import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock isBotOwner before import — we need to control admin determination per test
const mockIsBotOwner = vi.hoisted(() => vi.fn());
vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: mockIsBotOwner,
  };
});

import type { DiagnosticLog } from './types.js';
import { computeViewContext } from './viewContext.js';

const OWNER_DISCORD_ID = '111111111111111111';
const NON_OWNER_DISCORD_ID = '222222222222222222';
const ADMIN_DISCORD_ID = '999999999999999999';

function buildLog(personalityOwnerDiscordId?: string | null): DiagnosticLog {
  return {
    id: 'log-123',
    requestId: 'req-456',
    personalityId: 'pers-uuid',
    userId: OWNER_DISCORD_ID,
    guildId: 'guild-1',
    channelId: 'chan-1',
    model: 'glm-4.7',
    provider: 'z-ai',
    durationMs: 1000,
    createdAt: '2026-04-25T17:00:00Z',
    data: {
      meta: {
        requestId: 'req-456',
        personalityId: 'pers-uuid',
        personalityName: 'TestPersonality',
        personalityOwnerDiscordId,
        userId: OWNER_DISCORD_ID,
        guildId: 'guild-1',
        channelId: 'chan-1',
        timestamp: '2026-04-25T17:00:00Z',
      },
      // Other fields are not relevant to context computation
    } as DiagnosticLog['data'],
  };
}

describe('computeViewContext', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns canViewCharacter:true when inspector IS the personality owner', () => {
    mockIsBotOwner.mockReturnValue(false);
    const log = buildLog(OWNER_DISCORD_ID);
    const ctx = computeViewContext(log, OWNER_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(true);
  });

  it('returns canViewCharacter:false when inspector is NOT the personality owner', () => {
    mockIsBotOwner.mockReturnValue(false);
    const log = buildLog(OWNER_DISCORD_ID);
    const ctx = computeViewContext(log, NON_OWNER_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(false);
  });

  it('returns canViewCharacter:true when inspector is the bot admin (regardless of ownership)', () => {
    mockIsBotOwner.mockReturnValue(true);
    const log = buildLog(OWNER_DISCORD_ID);
    const ctx = computeViewContext(log, ADMIN_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(true);
    expect(mockIsBotOwner).toHaveBeenCalledWith(ADMIN_DISCORD_ID);
  });

  it('fails closed (canViewCharacter:false) for non-bot-owners when personalityOwnerDiscordId is undefined', () => {
    mockIsBotOwner.mockReturnValue(false);
    const log = buildLog(undefined);
    const ctx = computeViewContext(log, NON_OWNER_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(false);
    expect(ctx.isBotOwner).toBe(false);
  });

  it('fails closed (canViewCharacter:false) for non-bot-owners when personalityOwnerDiscordId is null', () => {
    mockIsBotOwner.mockReturnValue(false);
    const log = buildLog(null);
    const ctx = computeViewContext(log, NON_OWNER_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(false);
    expect(ctx.isBotOwner).toBe(false);
  });

  it('returns canViewCharacter:true for the bot owner when personalityOwnerDiscordId is null', () => {
    mockIsBotOwner.mockReturnValue(true);
    const log = buildLog(null);
    const ctx = computeViewContext(log, ADMIN_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(true);
    expect(ctx.isBotOwner).toBe(true);
  });

  it('returns canViewCharacter:false when ownerDiscordId is empty string', () => {
    mockIsBotOwner.mockReturnValue(false);
    const log = buildLog('');
    const ctx = computeViewContext(log, NON_OWNER_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(false);
    // Even if inspectorDiscordId were empty, empty ownerDiscordId fails closed.
    expect(computeViewContext(log, '').canViewCharacter).toBe(false);
  });

  it('sets isBotOwner:true for the bot owner', () => {
    mockIsBotOwner.mockReturnValue(true);
    const log = buildLog(OWNER_DISCORD_ID);
    const ctx = computeViewContext(log, ADMIN_DISCORD_ID);
    expect(ctx.isBotOwner).toBe(true);
  });

  it('sets isBotOwner:false for a personality owner who is not the bot owner', () => {
    mockIsBotOwner.mockReturnValue(false);
    const log = buildLog(OWNER_DISCORD_ID);
    const ctx = computeViewContext(log, OWNER_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(true);
    expect(ctx.isBotOwner).toBe(false);
  });

  it('sets both canViewCharacter:false and isBotOwner:false for an unrelated user', () => {
    mockIsBotOwner.mockReturnValue(false);
    const log = buildLog(OWNER_DISCORD_ID);
    const ctx = computeViewContext(log, NON_OWNER_DISCORD_ID);
    expect(ctx.canViewCharacter).toBe(false);
    expect(ctx.isBotOwner).toBe(false);
  });
});
