/**
 * Tests for defineCommand, defineContextMenuCommand, and applyUserInstallable
 */

import { describe, it, expect, vi } from 'vitest';
import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  ContextMenuCommandBuilder,
  InteractionContextType,
  SlashCommandBuilder,
} from 'discord.js';
import {
  applyUserInstallable,
  defineCommand,
  defineContextMenuCommand,
  VALID_COMMAND_KEYS,
  VALID_CONTEXT_MENU_COMMAND_KEYS,
} from './defineCommand.js';

describe('defineCommand / applyUserInstallable', () => {
  it('sets integration_types and contexts on SlashCommandBuilder when userInstallable is true', () => {
    const cmd = defineCommand({
      data: new SlashCommandBuilder().setName('demo').setDescription('Demo command'),
      userInstallable: true,
      execute: vi.fn(),
    });

    const json = cmd.data.toJSON();
    expect(json.integration_types).toEqual([
      ApplicationIntegrationType.GuildInstall,
      ApplicationIntegrationType.UserInstall,
    ]);
    expect(json.contexts).toEqual([
      InteractionContextType.Guild,
      InteractionContextType.BotDM,
      InteractionContextType.PrivateChannel,
    ]);
  });

  it('sets integration_types and contexts on ContextMenuCommandBuilder when userInstallable is true', () => {
    const cmd = defineContextMenuCommand({
      data: new ContextMenuCommandBuilder()
        .setName('Demo Menu')
        .setType(ApplicationCommandType.Message),
      userInstallable: true,
      deferralMode: 'none',
      execute: vi.fn(),
    });

    const json = cmd.data.toJSON();
    expect(json.integration_types).toEqual([0, 1]);
    expect(json.contexts).toEqual([0, 1, 2]);
  });

  it('leaves integration_types and contexts unset when userInstallable is omitted', () => {
    const slash = defineCommand({
      data: new SlashCommandBuilder().setName('plain').setDescription('Plain'),
      execute: vi.fn(),
    });
    const menu = defineContextMenuCommand({
      data: new ContextMenuCommandBuilder()
        .setName('Plain Menu')
        .setType(ApplicationCommandType.Message),
      execute: vi.fn(),
    });

    expect(slash.data.toJSON().integration_types).toBeUndefined();
    expect(slash.data.toJSON().contexts).toBeUndefined();
    expect(menu.data.toJSON().integration_types).toBeUndefined();
    expect(menu.data.toJSON().contexts).toBeUndefined();
  });

  it('returns plain objects without builder methods unchanged from applyUserInstallable', () => {
    const plain = { name: 'plain' };
    expect(applyUserInstallable(plain)).toBe(plain);
  });

  it('includes userInstallable in both VALID_COMMAND_KEYS and VALID_CONTEXT_MENU_COMMAND_KEYS', () => {
    expect(VALID_COMMAND_KEYS).toContain('userInstallable');
    expect(VALID_CONTEXT_MENU_COMMAND_KEYS).toContain('userInstallable');
  });
});
