/**
 * Tests for createSettingsCommandHandlers
 *
 * Verifies the shared router factory correctly extracts entity IDs and forwards
 * to the underlying handleSettingsXxx functions. Covers the guard/parse/forward
 * behavior that was previously duplicated across character/overrides.ts,
 * character/settings.ts, and channel/settings.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type {
  ButtonInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import type { SettingsDashboardConfig, SettingUpdateHandler } from './types.js';

vi.mock('./types.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./types.js')>();
  return {
    ...actual,
    isSettingsInteraction: vi.fn(),
    parseSettingsCustomId: vi.fn(),
  };
});

vi.mock('./SettingsDashboardHandler.js', () => ({
  handleSettingsSelectMenu: vi.fn(),
  handleSettingsButton: vi.fn(),
}));

vi.mock('./settingsModalSubmit.js', () => ({
  handleSettingsModal: vi.fn(),
}));

// Imports must come AFTER vi.mock calls
import { isSettingsInteraction, parseSettingsCustomId } from './types.js';
import { handleSettingsSelectMenu, handleSettingsButton } from './SettingsDashboardHandler.js';
import { handleSettingsModal } from './settingsModalSubmit.js';
import { createSettingsCommandHandlers } from './createSettingsCommandHandlers.js';

// Test fixtures
const TEST_ENTITY_TYPE = 'character-test';

const testConfig = {
  level: 'user-personality',
  entityType: TEST_ENTITY_TYPE,
  titlePrefix: 'Test',
  color: 0x5865f2,
  settings: [],
} as unknown as SettingsDashboardConfig;

/**
 * A minimal mock for the boundary types of the three interaction types.
 * We never call real discord.js methods — the factory only reads `customId`.
 */
function makeButtonInteraction(customId: string): ButtonInteraction {
  return { customId } as unknown as ButtonInteraction;
}
function makeSelectMenuInteraction(customId: string): StringSelectMenuInteraction {
  return { customId } as unknown as StringSelectMenuInteraction;
}
function makeModalInteraction(customId: string): ModalSubmitInteraction {
  return { customId } as unknown as ModalSubmitInteraction;
}

describe('createSettingsCommandHandlers', () => {
  const mockUpdateHandler: SettingUpdateHandler = vi.fn();
  const mockCreateUpdateHandler = vi.fn(() => mockUpdateHandler);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockCreateUpdateHandler.mockReturnValue(mockUpdateHandler);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isInteraction', () => {
    it('delegates to isSettingsInteraction with the configured entityType', () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      const result = handlers.isInteraction('character-test::button::xyz');

      expect(result).toBe(true);
      expect(isSettingsInteraction).toHaveBeenCalledWith(
        'character-test::button::xyz',
        TEST_ENTITY_TYPE
      );
    });

    it('returns false when isSettingsInteraction returns false', () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(false);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      const result = handlers.isInteraction('other-type::button::xyz');

      expect(result).toBe(false);
      expect(isSettingsInteraction).toHaveBeenCalledWith(
        'other-type::button::xyz',
        TEST_ENTITY_TYPE
      );
    });
  });

  describe('handleButton', () => {
    it('forwards to handleSettingsButton with the extracted entityId and the bound reset handler', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue({
        entityType: TEST_ENTITY_TYPE,
        action: 'button',
        entityId: 'personality-uuid-123',
      });
      const boundResetHandler = vi.fn();
      const mockCreateResetHandler = vi.fn().mockReturnValue(boundResetHandler);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: mockCreateResetHandler,
      });
      const interaction = makeButtonInteraction('character-test::button::personality-uuid-123');

      await handlers.handleButton(interaction);

      expect(mockCreateUpdateHandler).toHaveBeenCalledWith('personality-uuid-123');
      // createResetHandler is now REQUIRED — every dashboard wires a batch
      // clear, so the router always forwards the bound handler it built.
      expect(mockCreateResetHandler).toHaveBeenCalledWith('personality-uuid-123');
      expect(handleSettingsButton).toHaveBeenCalledWith(
        interaction,
        testConfig,
        mockUpdateHandler,
        boundResetHandler
      );
    });

    it('binds and forwards the reset handler when createResetHandler is wired', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue({
        entityType: TEST_ENTITY_TYPE,
        action: 'reset',
        entityId: 'personality-uuid-123',
      });
      const boundResetHandler = vi.fn();
      const mockCreateResetHandler = vi.fn().mockReturnValue(boundResetHandler);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: mockCreateResetHandler,
      });
      const interaction = makeButtonInteraction('character-test::reset::personality-uuid-123');

      await handlers.handleButton(interaction);

      // The entityId binding must reach the reset factory too.
      expect(mockCreateResetHandler).toHaveBeenCalledWith('personality-uuid-123');
      expect(handleSettingsButton).toHaveBeenCalledWith(
        interaction,
        testConfig,
        mockUpdateHandler,
        boundResetHandler
      );
    });

    it('returns early without forwarding when isSettingsInteraction returns false', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(false);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      await handlers.handleButton(makeButtonInteraction('other-type::button::xyz'));

      expect(parseSettingsCustomId).not.toHaveBeenCalled();
      expect(mockCreateUpdateHandler).not.toHaveBeenCalled();
      expect(handleSettingsButton).not.toHaveBeenCalled();
    });

    it('returns early when parseSettingsCustomId returns null', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue(null);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      await handlers.handleButton(makeButtonInteraction('character-test::button::'));

      expect(mockCreateUpdateHandler).not.toHaveBeenCalled();
      expect(handleSettingsButton).not.toHaveBeenCalled();
    });
  });

  describe('handleSelectMenu', () => {
    it('forwards to handleSettingsSelectMenu with the extracted entityId', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue({
        entityType: TEST_ENTITY_TYPE,
        action: 'select',
        entityId: 'personality-uuid-456',
      });

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });
      const interaction = makeSelectMenuInteraction('character-test::select::personality-uuid-456');

      await handlers.handleSelectMenu(interaction);

      // Select menus only navigate — no update handler is built for them
      // (buttons/modals still receive one; see their tests below).
      expect(mockCreateUpdateHandler).not.toHaveBeenCalled();
      expect(handleSettingsSelectMenu).toHaveBeenCalledWith(interaction, testConfig);
    });

    it('returns early when isSettingsInteraction returns false', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(false);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      await handlers.handleSelectMenu(makeSelectMenuInteraction('nope::select::xyz'));

      expect(handleSettingsSelectMenu).not.toHaveBeenCalled();
    });

    it('returns early when parseSettingsCustomId returns null', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue(null);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      await handlers.handleSelectMenu(makeSelectMenuInteraction('character-test::select::'));

      expect(mockCreateUpdateHandler).not.toHaveBeenCalled();
      expect(handleSettingsSelectMenu).not.toHaveBeenCalled();
    });
  });

  describe('handleModal', () => {
    it('forwards to handleSettingsModal with the extracted entityId', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue({
        entityType: TEST_ENTITY_TYPE,
        action: 'modal',
        entityId: 'channel-id-789',
      });

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });
      const interaction = makeModalInteraction('character-test::modal::channel-id-789');

      await handlers.handleModal(interaction);

      expect(mockCreateUpdateHandler).toHaveBeenCalledWith('channel-id-789');
      expect(handleSettingsModal).toHaveBeenCalledWith(interaction, testConfig, mockUpdateHandler);
    });

    it('returns early when isSettingsInteraction returns false', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(false);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      await handlers.handleModal(makeModalInteraction('nope::modal::xyz'));

      expect(handleSettingsModal).not.toHaveBeenCalled();
    });

    it('returns early when parseSettingsCustomId returns null', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue(null);

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      await handlers.handleModal(makeModalInteraction('character-test::modal::'));

      expect(mockCreateUpdateHandler).not.toHaveBeenCalled();
      expect(handleSettingsModal).not.toHaveBeenCalled();
    });
  });

  describe('a per-presser config', () => {
    it('resolves the config from the presser on all three routers', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue({
        entityType: TEST_ENTITY_TYPE,
        action: 'button',
        entityId: 'entity-abc',
      });
      const otherConfig = { ...testConfig, titlePrefix: 'Other' };
      const settingsConfig = vi.fn((userId: string) =>
        userId === 'owner' ? testConfig : otherConfig
      );
      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });
      const as = <T>(userId: string): T => ({ customId: 'x', user: { id: userId } }) as T;

      await handlers.handleButton(as<ButtonInteraction>('owner'));
      await handlers.handleSelectMenu(as<StringSelectMenuInteraction>('someone'));
      await handlers.handleModal(as<ModalSubmitInteraction>('owner'));

      expect(vi.mocked(handleSettingsButton).mock.calls[0][1]).toBe(testConfig);
      expect(vi.mocked(handleSettingsSelectMenu).mock.calls[0][1]).toBe(otherConfig);
      expect(vi.mocked(handleSettingsModal).mock.calls[0][1]).toBe(testConfig);
    });
  });

  describe('createUpdateHandler invocation', () => {
    it('calls createUpdateHandler exactly once per interaction with the parsed entityId', async () => {
      vi.mocked(isSettingsInteraction).mockReturnValue(true);
      vi.mocked(parseSettingsCustomId).mockReturnValue({
        entityType: TEST_ENTITY_TYPE,
        action: 'button',
        entityId: 'entity-abc',
      });

      const handlers = createSettingsCommandHandlers({
        entityType: TEST_ENTITY_TYPE,
        settingsConfig: testConfig,
        createUpdateHandler: mockCreateUpdateHandler,
        createResetHandler: vi.fn(() => vi.fn()),
      });

      await handlers.handleButton(makeButtonInteraction('character-test::button::entity-abc'));

      expect(mockCreateUpdateHandler).toHaveBeenCalledTimes(1);
      expect(mockCreateUpdateHandler).toHaveBeenCalledWith('entity-abc');
    });
  });
});
