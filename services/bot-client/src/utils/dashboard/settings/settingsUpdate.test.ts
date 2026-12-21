/**
 * Tests for shared mapSettingToApiUpdate utility
 */

import { describe, it, expect, vi } from 'vitest';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { mapSettingToApiUpdate, buildClearBody, handleSetButton } from './settingsUpdate.js';
import { ALL_SETTINGS, EXTENDED_CONTEXT_SETTINGS } from './settingsConfig.js';
import {
  type SettingsDashboardConfig,
  type SettingsDashboardSession,
  DashboardView,
  SettingType,
} from './types.js';

vi.mock('./SettingsSessionStorage.js', () => ({
  storeSession: vi.fn().mockResolvedValue(undefined),
}));

describe('mapSettingToApiUpdate', () => {
  describe('maxMessages', () => {
    it('should map numeric value', () => {
      expect(mapSettingToApiUpdate('maxMessages', 75)).toEqual({ maxMessages: 75 });
    });

    it('should map null (auto/clear)', () => {
      expect(mapSettingToApiUpdate('maxMessages', null)).toEqual({ maxMessages: null });
    });
  });

  describe('maxAge', () => {
    it('should map numeric value (seconds)', () => {
      expect(mapSettingToApiUpdate('maxAge', 3600)).toEqual({ maxAge: 3600 });
    });

    it('should map null (auto) to null', () => {
      expect(mapSettingToApiUpdate('maxAge', null)).toEqual({ maxAge: null });
    });

    it('should pass -1 (off) through as the wire OFF sentinel — distinct from auto', () => {
      // Collapsing -1 to null was the off-vs-inherit bug: "off" silently
      // meant "inherit" because null on the wire clears the override.
      expect(mapSettingToApiUpdate('maxAge', -1)).toEqual({ maxAge: -1 });
    });
  });

  describe('maxImages', () => {
    it('should map numeric value', () => {
      expect(mapSettingToApiUpdate('maxImages', 5)).toEqual({ maxImages: 5 });
    });

    it('should map null (auto/clear)', () => {
      expect(mapSettingToApiUpdate('maxImages', null)).toEqual({ maxImages: null });
    });
  });

  describe('crossChannelHistoryEnabled', () => {
    it('should map an enum value', () => {
      expect(mapSettingToApiUpdate('crossChannelHistoryEnabled', true)).toEqual({
        crossChannelHistoryEnabled: true,
      });
    });

    it('should map null (auto/clear)', () => {
      expect(mapSettingToApiUpdate('crossChannelHistoryEnabled', null)).toEqual({
        crossChannelHistoryEnabled: null,
      });
    });
  });

  describe('crossChannelRenderMode', () => {
    it('should map enum value', () => {
      expect(mapSettingToApiUpdate('crossChannelRenderMode', 'user-only')).toEqual({
        crossChannelRenderMode: 'user-only',
      });
    });
  });

  describe('crossChannelMaxMessages', () => {
    it('should map numeric value', () => {
      expect(mapSettingToApiUpdate('crossChannelMaxMessages', 20)).toEqual({
        crossChannelMaxMessages: 20,
      });
    });

    it('should map null (auto/clear)', () => {
      expect(mapSettingToApiUpdate('crossChannelMaxMessages', null)).toEqual({
        crossChannelMaxMessages: null,
      });
    });
  });

  describe('retired settings', () => {
    it('returns null for the removed focusModeEnabled knob', () => {
      expect(mapSettingToApiUpdate('focusModeEnabled', true)).toBeNull();
    });
  });

  describe('shareLtmAcrossPersonalities', () => {
    it('should map an enum value', () => {
      expect(mapSettingToApiUpdate('shareLtmAcrossPersonalities', false)).toEqual({
        shareLtmAcrossPersonalities: false,
      });
    });
  });

  describe('memoryScoreThreshold', () => {
    it('should map numeric value', () => {
      expect(mapSettingToApiUpdate('memoryScoreThreshold', 0.7)).toEqual({
        memoryScoreThreshold: 0.7,
      });
    });

    it('should map null (auto/clear)', () => {
      expect(mapSettingToApiUpdate('memoryScoreThreshold', null)).toEqual({
        memoryScoreThreshold: null,
      });
    });
  });

  describe('memoryLimit', () => {
    it('should map numeric value', () => {
      expect(mapSettingToApiUpdate('memoryLimit', 50)).toEqual({
        memoryLimit: 50,
      });
    });

    it('should map null (auto/clear)', () => {
      expect(mapSettingToApiUpdate('memoryLimit', null)).toEqual({
        memoryLimit: null,
      });
    });
  });

  describe('footerStyle', () => {
    it('should map an enum value', () => {
      expect(mapSettingToApiUpdate('footerStyle', 'off')).toEqual({
        footerStyle: 'off',
      });
    });

    it('should map null (auto/clear)', () => {
      expect(mapSettingToApiUpdate('footerStyle', null)).toEqual({
        footerStyle: null,
      });
    });
  });

  describe('unknown setting', () => {
    it('should return null for unrecognized setting ID', () => {
      expect(mapSettingToApiUpdate('unknownSetting', 42)).toBeNull();
    });
  });

  describe('completeness guard', () => {
    it('should handle every setting defined in ALL_SETTINGS', () => {
      for (const setting of ALL_SETTINGS) {
        const result = mapSettingToApiUpdate(setting.id, 'test-value');
        expect(result).not.toBeNull();
      }
    });
  });
});

describe('buildClearBody', () => {
  it('merges each setting id its own null mapping into one body', () => {
    expect(buildClearBody(['maxMessages', 'maxAge', 'footerStyle'])).toEqual({
      maxMessages: null,
      maxAge: null,
      footerStyle: null,
    });
  });

  it('returns null for an empty list — fail closed, write nothing', () => {
    expect(buildClearBody([])).toBeNull();
  });

  it('returns null when any id is unknown to the cascade body', () => {
    expect(buildClearBody(['maxMessages', 'unknownSetting'])).toBeNull();
  });

  it('returns null for a system setting id, which has no cascade mapping', () => {
    expect(buildClearBody(['extractionEnabled'])).toBeNull();
  });
});

describe('handleSetButton', () => {
  // Direct tests for the branches best pinned at the function seam (guards
  // and the update-result contract); the full ack-then-dispatch flow is
  // exercised through handleSettingsButton in SettingsDashboardHandler.test.ts.
  const config = {
    level: 'channel',
    entityType: 'test-settings',
    titlePrefix: 'Test',
    color: 0x5865f2,
    settings: EXTENDED_CONTEXT_SETTINGS,
    scopeNote: () => 'test scope',
  } as SettingsDashboardConfig;

  function makeSession(): SettingsDashboardSession {
    return {
      level: 'channel',
      entityId: 'entity-1',
      entityName: '#test',
      userId: 'user-123',
      messageId: 'msg-1',
      channelId: 'chan-1',
      lastActivityAt: new Date(),
      view: DashboardView.OVERVIEW,
      data: {
        maxMessages: {
          localValue: null,
          hasLocalOverride: false,
          effectiveValue: 50,
          source: 'admin',
          parentValue: 50,
        },
      },
    };
  }

  function makeInteraction() {
    return {
      user: { id: 'user-123' },
      followUp: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
    } as unknown as ButtonInteraction & {
      followUp: ReturnType<typeof vi.fn>;
      editReply: ReturnType<typeof vi.fn>;
    };
  }

  it('notifies and skips the update handler when extra is missing', async () => {
    const interaction = makeInteraction();
    const updateHandler = vi.fn();

    await handleSetButton(interaction, config, makeSession(), undefined, updateHandler);

    expect(updateHandler).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Invalid button data') })
    );
  });

  it('rejects an unknown settingId before calling the update handler', async () => {
    const interaction = makeInteraction();
    const updateHandler = vi.fn();

    await handleSetButton(interaction, config, makeSession(), 'nonexistent:true', updateHandler);

    expect(updateHandler).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Unknown setting.' })
    );
  });

  it('parses auto to null and forwards it across the update seam', async () => {
    const interaction = makeInteraction();
    const updateHandler = vi.fn().mockResolvedValue({ success: true });

    await handleSetButton(interaction, config, makeSession(), 'maxMessages:auto', updateHandler);

    expect(updateHandler).toHaveBeenCalledWith(
      interaction,
      expect.objectContaining({ entityId: 'entity-1' }),
      'maxMessages',
      null
    );
  });

  it('surfaces the update handler failure without re-rendering', async () => {
    const interaction = makeInteraction();
    const updateHandler = vi.fn().mockResolvedValue({ success: false, error: 'API down' });

    await handleSetButton(interaction, config, makeSession(), 'maxMessages:25', updateHandler);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('API down') })
    );
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it('rejects :true on a disableOnly setting ephemerally without calling updateHandler', async () => {
    const disableOnlyConfig: SettingsDashboardConfig = {
      ...config,
      settings: [
        {
          id: 'crossChannelHistoryEnabled',
          label: 'Cross-Channel History',
          emoji: '🔀',
          description: 'Cross-channel history',
          type: SettingType.TRI_STATE,
          disableOnly: true,
        },
      ],
    };
    const interaction = makeInteraction();
    const updateHandler = vi.fn();

    await handleSetButton(
      interaction,
      disableOnlyConfig,
      makeSession(),
      'crossChannelHistoryEnabled:true',
      updateHandler
    );

    expect(updateHandler).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      content:
        'Only individual users can enable this setting — at this tier you can only disable it or leave it on Auto.',
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it('allows :false and :auto on a disableOnly setting', async () => {
    const disableOnlyConfig: SettingsDashboardConfig = {
      ...config,
      settings: [
        {
          id: 'crossChannelHistoryEnabled',
          label: 'Cross-Channel History',
          emoji: '🔀',
          description: 'Cross-channel history',
          type: SettingType.TRI_STATE,
          disableOnly: true,
        },
      ],
    };

    const falseInteraction = makeInteraction();
    const falseHandler = vi.fn().mockResolvedValue({ success: true });
    await handleSetButton(
      falseInteraction,
      disableOnlyConfig,
      makeSession(),
      'crossChannelHistoryEnabled:false',
      falseHandler
    );
    expect(falseHandler).toHaveBeenCalledWith(
      falseInteraction,
      expect.objectContaining({ entityId: 'entity-1' }),
      'crossChannelHistoryEnabled',
      false
    );

    const autoInteraction = makeInteraction();
    const autoHandler = vi.fn().mockResolvedValue({ success: true });
    await handleSetButton(
      autoInteraction,
      disableOnlyConfig,
      makeSession(),
      'crossChannelHistoryEnabled:auto',
      autoHandler
    );
    expect(autoHandler).toHaveBeenCalledWith(
      autoInteraction,
      expect.objectContaining({ entityId: 'entity-1' }),
      'crossChannelHistoryEnabled',
      null
    );
  });
});
