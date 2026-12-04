/**
 * Tests for SettingsSessionStorage
 *
 * Tests the thin Redis-backed SessionManager wrappers. Update handlers are
 * NOT session state — they're rebuilt per-interaction (see the production
 * file's header for why the old handler Map was removed).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SettingsDashboardSession } from './types.js';

// Mock SessionManager
const mockSessionManager = {
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
};

vi.mock('../SessionManager.js', () => ({
  getSessionManager: () => mockSessionManager,
}));

import { storeSession, getSession, deleteSession } from './SettingsSessionStorage.js';

describe('SettingsSessionStorage', () => {
  const mockSession: SettingsDashboardSession = {
    level: 'global',
    entityId: 'global',
    entityName: 'Global Settings',
    data: {
      maxMessages: {
        localValue: 50,
        hasLocalOverride: true,
        effectiveValue: 50,
        source: 'admin',
        parentValue: 50,
      },
      maxAge: {
        localValue: null,
        hasLocalOverride: false,
        effectiveValue: null,
        source: 'hardcoded',
        parentValue: null,
      },
      maxImages: {
        localValue: 5,
        hasLocalOverride: true,
        effectiveValue: 5,
        source: 'admin',
        parentValue: 10,
      },
      crossChannelHistoryEnabled: {
        localValue: null,
        hasLocalOverride: false,
        effectiveValue: false,
        source: 'hardcoded',
        parentValue: false,
      },
      shareLtmAcrossPersonalities: {
        localValue: null,
        hasLocalOverride: false,
        effectiveValue: false,
        source: 'hardcoded',
        parentValue: false,
      },
      footerStyle: {
        localValue: null,
        hasLocalOverride: false,
        effectiveValue: 'compact',
        source: 'hardcoded',
        parentValue: true,
      },
      memoryScoreThreshold: {
        localValue: null,
        hasLocalOverride: false,
        effectiveValue: 0.5,
        source: 'hardcoded',
        parentValue: 0.5,
      },
      memoryLimit: {
        localValue: null,
        hasLocalOverride: false,
        effectiveValue: 20,
        source: 'hardcoded',
        parentValue: 20,
      },
      voiceResponseMode: {
        localValue: null,
        hasLocalOverride: false,
        effectiveValue: 'always' as const,
        source: 'hardcoded',
        parentValue: 'always' as const,
      },
      voiceTranscriptionEnabled: {
        localValue: null,
        hasLocalOverride: false,
        effectiveValue: false,
        source: 'hardcoded',
        // Deliberately distinct from effectiveValue: this suite only exercises
        // Redis round-trip serialization, and a parentValue that differs from
        // its neighbor is what proves the field is carried independently
        // rather than reconstructed. Not a resolution-consistency fixture.
        parentValue: true,
      },
    },
    view: 'overview' as never,
    userId: 'user-123',
    messageId: 'msg-123',
    channelId: 'channel-123',
    lastActivityAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('storeSession', () => {
    it('should store session in SessionManager with correct params', async () => {
      await storeSession(mockSession, 'admin-settings');

      expect(mockSessionManager.set).toHaveBeenCalledWith({
        userId: 'user-123',
        entityType: 'admin-settings',
        entityId: 'global',
        data: mockSession,
        messageId: 'msg-123',
        channelId: 'channel-123',
      });
    });
  });

  describe('getSession', () => {
    it('should return session data when found', async () => {
      mockSessionManager.get.mockResolvedValue({ data: mockSession });

      const result = await getSession('user-123', 'admin-settings', 'global');

      expect(result).toEqual(mockSession);
      expect(mockSessionManager.get).toHaveBeenCalledWith('user-123', 'admin-settings', 'global');
    });

    it('should return null when session not found', async () => {
      mockSessionManager.get.mockResolvedValue(null);

      const result = await getSession('user-123', 'admin-settings', 'global');

      expect(result).toBeNull();
    });

    it('should return null when session exists but data is undefined', async () => {
      mockSessionManager.get.mockResolvedValue({ data: undefined });

      const result = await getSession('user-123', 'admin-settings', 'global');

      expect(result).toBeNull();
    });
  });

  describe('deleteSession', () => {
    it('should delete session from SessionManager', async () => {
      await deleteSession('user-123', 'admin-settings', 'global');

      expect(mockSessionManager.delete).toHaveBeenCalledWith(
        'user-123',
        'admin-settings',
        'global'
      );
    });
  });
});
