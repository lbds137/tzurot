/**
 * Tests for CommandHandler
 *
 * Tests command loading, routing, and error handling for Discord slash commands.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CommandHandler } from './CommandHandler.js';
import { InfraError } from '@tzurot/clients';
import { Collection, MessageFlags, type SlashCommandBuilder } from 'discord.js';
import type {
  ModalSubmitInteraction,
  AutocompleteInteraction,
  ButtonInteraction,
  StringSelectMenuInteraction,
} from 'discord.js';
import type { Command } from '../types.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import { renderSpec } from '../ux/render/render.js';
import { ackUpdate } from '../ux/render/reply.js';

// Mock dependencies
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

// Mock filesystem operations
vi.mock('node:fs', () => ({
  readdirSync: vi.fn(),
  statSync: vi.fn(),
}));

// The listing tests resolve commands/preset/index.*; stub it so no real command module graph loads.
// Deliberately exportless because the listing tests only exercise the readdirSync walk, never the module's exports.
vi.mock('../commands/preset/index.js', () => ({}));

const mockEmitCommandEvent = vi.fn();
vi.mock('../observability/emitCommandEvent.js', () => ({
  emitCommandEvent: (...args: unknown[]) => mockEmitCommandEvent(...args),
}));

const mockReportError = vi.fn();
vi.mock('../observability/ErrorChannelReporter.js', () => ({
  reportError: (...args: unknown[]) => mockReportError(...args),
}));

import { readdirSync, statSync } from 'node:fs';

describe('CommandHandler', () => {
  let handler: CommandHandler;

  beforeEach(() => {
    vi.clearAllMocks();
    handler = new CommandHandler();
  });

  describe('constructor', () => {
    it('should initialize with empty commands collection', () => {
      expect(handler.getCommands()).toBeInstanceOf(Collection);
      expect(handler.getCommands().size).toBe(0);
    });
  });

  describe('loadCommands', () => {
    it('should load valid command files', async () => {
      // Mock filesystem to return a single command file
      vi.mocked(readdirSync).mockReturnValue(['ping.ts'] as any);
      vi.mocked(statSync).mockReturnValue({ isDirectory: () => false } as any);

      // Mock dynamic import to return a valid command
      vi.doMock('/mock/commands/ping.ts', () => ({
        data: {
          name: 'ping',
          description: 'Replies with Pong!',
        },
        execute: vi.fn(),
      }));

      // Note: This test is limited because we can't easily mock dynamic imports
      // In real usage, the command files would be loaded from the actual filesystem
      // For now, we'll test that the method completes without errors
      await expect(handler.loadCommands()).resolves.not.toThrow();
    });

    it('should skip files without data or execute', async () => {
      vi.mocked(readdirSync).mockReturnValue(['invalid.ts'] as any);
      vi.mocked(statSync).mockReturnValue({ isDirectory: () => false } as any);

      await expect(handler.loadCommands()).resolves.not.toThrow();

      // Should not add invalid command
      expect(handler.getCommands().size).toBe(0);
    });
  });

  describe('getCommandFiles (Index or Root pattern)', () => {
    /**
     * Tests for the "Index or Root" filtering pattern that reduces log noise.
     * Only index.ts files in subdirectories and root-level files should be loaded.
     */

    it('should include root-level .ts files', async () => {
      // Simulate: commands/ping.ts (root level file)
      vi.mocked(readdirSync).mockReturnValue(['ping.ts'] as any);
      vi.mocked(statSync).mockReturnValue({ isDirectory: () => false } as any);

      await handler.loadCommands();

      // The file should be attempted (even if import fails)
      expect(readdirSync).toHaveBeenCalled();
    });

    it('should include index.ts in subdirectories', async () => {
      // Simulate: commands/preset/index.ts
      vi.mocked(readdirSync)
        .mockReturnValueOnce(['preset'] as any) // Root level - directory
        .mockReturnValueOnce(['index.ts', 'list.ts', 'api.ts'] as any); // Inside preset/

      vi.mocked(statSync).mockImplementation((path: any) => {
        const pathStr = String(path);
        if (pathStr.endsWith('preset')) {
          return { isDirectory: () => true } as any;
        }
        return { isDirectory: () => false } as any;
      });

      await handler.loadCommands();

      // Should have read both directories
      expect(readdirSync).toHaveBeenCalledTimes(2);
    });

    it('should skip non-index files in subdirectories (no log noise)', async () => {
      // This is the key test - list.ts, api.ts, etc. should be silently skipped
      // Simulate: commands/preset/ with index.ts and helper files
      const mockReaddir = vi.mocked(readdirSync);
      const mockStat = vi.mocked(statSync);

      mockReaddir
        .mockReturnValueOnce(['preset'] as any) // Root has one directory
        .mockReturnValueOnce(['index.ts', 'list.ts', 'create.ts', 'api.ts'] as any); // preset/ contents

      mockStat.mockImplementation((path: any) => {
        const pathStr = String(path);
        if (pathStr.endsWith('preset')) {
          return { isDirectory: () => true } as any;
        }
        return { isDirectory: () => false } as any;
      });

      // loadCommands will try to import files - we just verify it doesn't crash
      // and that the filtering logic works (only index.ts should be processed)
      await handler.loadCommands();

      // Verify the directory structure was traversed
      expect(mockReaddir).toHaveBeenCalledTimes(2);
    });

    it('should not recurse into nested subdirectories (e.g., admin/debug/)', async () => {
      // Simulate: commands/preset/global/ — nested directory should be ignored entirely
      const mockReaddir = vi.mocked(readdirSync);
      const mockStat = vi.mocked(statSync);

      mockReaddir
        .mockReturnValueOnce(['preset'] as any) // Root
        .mockReturnValueOnce(['index.ts', 'global'] as any); // preset/
      // No third mock — global/ is never scanned (only one level of recursion)

      mockStat.mockImplementation((path: any) => {
        const pathStr = String(path);
        if (pathStr.endsWith('preset') || pathStr.endsWith('global')) {
          return { isDirectory: () => true } as any;
        }
        return { isDirectory: () => false } as any;
      });

      await handler.loadCommands();

      // Should only traverse root + one level deep (not nested directories)
      expect(mockReaddir).toHaveBeenCalledTimes(2);
    });

    it('should skip .d.ts declaration files', async () => {
      vi.mocked(readdirSync).mockReturnValue(['ping.ts', 'ping.d.ts'] as any);
      vi.mocked(statSync).mockReturnValue({ isDirectory: () => false } as any);

      await handler.loadCommands();

      // Should complete without errors - .d.ts files are filtered out
      expect(readdirSync).toHaveBeenCalled();
    });

    it('should include .js files for compiled output', async () => {
      // In production, files are .js not .ts
      vi.mocked(readdirSync).mockReturnValue(['ping.js'] as any);
      vi.mocked(statSync).mockReturnValue({ isDirectory: () => false } as any);

      await handler.loadCommands();

      expect(readdirSync).toHaveBeenCalled();
    });

    it('should include index.js in subdirectories for compiled output', async () => {
      // Production: commands/preset/index.js
      vi.mocked(readdirSync)
        .mockReturnValueOnce(['preset'] as any)
        .mockReturnValueOnce(['index.js', 'list.js'] as any);

      vi.mocked(statSync).mockImplementation((path: any) => {
        const pathStr = String(path);
        if (pathStr.endsWith('preset')) {
          return { isDirectory: () => true } as any;
        }
        return { isDirectory: () => false } as any;
      });

      await handler.loadCommands();

      expect(readdirSync).toHaveBeenCalledTimes(2);
    });
  });

  describe('handleModalInteraction / handleComponentInteraction', () => {
    beforeEach(() => {
      // Add a mock command to the handler
      const mockCommand: Command = {
        data: {
          name: 'test',
          description: 'Test command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn().mockResolvedValue(undefined),
      };

      handler.getCommands().set('test', mockCommand);
      // Also register the prefix for modal routing
      // Access private map via type assertion for testing
      (handler as any).prefixToCommand.set('test', mockCommand);
    });

    it('should ignore modal submit when command has no handleModal', async () => {
      // Commands without handleModal export do not handle modals (no fallback to execute)
      const mockInteraction = {
        customId: 'test::create',
        reply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ModalSubmitInteraction;

      await handler.handleModalInteraction(mockInteraction);

      const command = handler.getCommands().get('test');
      // execute should NOT be called - modals require handleModal
      expect(command?.execute).not.toHaveBeenCalled();
    });

    it('should call handleModal when defined on command', async () => {
      const mockHandleModal = vi.fn().mockResolvedValue(undefined);
      const mockCommand: Command = {
        data: {
          name: 'modal-test',
          description: 'Test command with handleModal',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn().mockResolvedValue(undefined),
        handleModal: mockHandleModal,
      };

      handler.getCommands().set('modal-test', mockCommand);
      (handler as any).prefixToCommand.set('modal-test', mockCommand);

      const mockInteraction = {
        customId: 'modal-test::create',
        reply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ModalSubmitInteraction;

      await handler.handleModalInteraction(mockInteraction);

      expect(mockHandleModal).toHaveBeenCalledWith(mockInteraction);
      expect(mockCommand.execute).not.toHaveBeenCalled();
    });

    it('should extract command name from modal customId using :: delimiter', async () => {
      // Set up a command with handleModal to test the extraction
      const mockHandleModal = vi.fn().mockResolvedValue(undefined);
      const mockCommand: Command = {
        data: {
          name: 'test',
          description: 'Test command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn().mockResolvedValue(undefined),
        handleModal: mockHandleModal,
      };

      handler.getCommands().set('test', mockCommand);
      (handler as any).prefixToCommand.set('test', mockCommand);

      const mockInteraction = {
        customId: 'test::edit::entity-123',
        reply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ModalSubmitInteraction;

      await handler.handleModalInteraction(mockInteraction);

      // Should extract 'test' from 'test::edit::entity-123' and call handleModal
      expect(mockHandleModal).toHaveBeenCalledWith(mockInteraction);
      expect(mockCommand.execute).not.toHaveBeenCalled();
    });

    it('should route to command via componentPrefixes', async () => {
      const mockHandleModal = vi.fn().mockResolvedValue(undefined);
      const mockCommand: Command = {
        data: {
          name: 'admin',
          description: 'Admin command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn().mockResolvedValue(undefined),
        handleModal: mockHandleModal,
        componentPrefixes: ['admin-settings'],
      };

      handler.getCommands().set('admin', mockCommand);
      // Register both the command name and the additional prefix
      (handler as any).prefixToCommand.set('admin', mockCommand);
      (handler as any).prefixToCommand.set('admin-settings', mockCommand);

      const mockInteraction = {
        customId: 'admin-settings::modal::global::maxAge',
        reply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ModalSubmitInteraction;

      await handler.handleModalInteraction(mockInteraction);

      expect(mockHandleModal).toHaveBeenCalledWith(mockInteraction);
    });

    it('should not throw when modal error reply itself fails', async () => {
      const mockCommand: Command = {
        data: {
          name: 'modal-fail',
          description: 'Failing modal command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        handleModal: vi.fn().mockRejectedValue(new Error('Modal handler failed')),
      };

      handler.getCommands().set('modal-fail', mockCommand);
      (handler as any).prefixToCommand.set('modal-fail', mockCommand);

      const mockInteraction = {
        customId: 'modal-fail::edit::entity-123',
        reply: vi.fn().mockRejectedValue(new Error('Interaction has already been acknowledged.')),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ModalSubmitInteraction;

      await expect(handler.handleModalInteraction(mockInteraction)).resolves.toBeUndefined();
    });

    it('should early-return when command has no handleSelectMenu handler', async () => {
      // Covers the defensive warn branch when a select-menu interaction's
      // customId prefix routes to a command that doesn't declare a
      // handleSelectMenu. Without this guard we'd TypeError on the
      // undefined call.
      const mockCommand: Command = {
        data: {
          name: 'no-select',
          description: 'Command with no select menu handler',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        componentPrefixes: ['no-select'],
        // Intentionally no handleSelectMenu defined
      };

      handler.getCommands().set('no-select', mockCommand);
      (handler as any).prefixToCommand.set('no-select', mockCommand);

      const mockInteraction = {
        customId: 'no-select::pick::option-1',
        isStringSelectMenu: () => true,
        isButton: () => false,
        reply: vi.fn(),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as StringSelectMenuInteraction;

      await expect(handler.handleComponentInteraction(mockInteraction)).resolves.toBeUndefined();
      // Should not attempt a reply — defensive early return, not an error-to-user case
      expect(mockInteraction.reply).not.toHaveBeenCalled();
    });

    it('should early-return when command has no handleButton handler', async () => {
      // Symmetric to the handleSelectMenu case — a button interaction whose
      // customId prefix routes to a command without handleButton should
      // short-circuit rather than TypeError.
      const mockCommand: Command = {
        data: {
          name: 'no-button',
          description: 'Command with no button handler',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        componentPrefixes: ['no-button'],
        // Intentionally no handleButton defined
      };

      handler.getCommands().set('no-button', mockCommand);
      (handler as any).prefixToCommand.set('no-button', mockCommand);

      const mockInteraction = {
        customId: 'no-button::click::123',
        isStringSelectMenu: () => false,
        isButton: () => true,
        reply: vi.fn(),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ButtonInteraction;

      await expect(handler.handleComponentInteraction(mockInteraction)).resolves.toBeUndefined();
      expect(mockInteraction.reply).not.toHaveBeenCalled();
    });

    it('should not throw when component error reply itself fails', async () => {
      const mockCommand: Command = {
        data: {
          name: 'comp-fail',
          description: 'Failing component command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        handleButton: vi.fn().mockRejectedValue(new Error('Button handler failed')),
        componentPrefixes: ['comp-fail'],
      };

      handler.getCommands().set('comp-fail', mockCommand);
      (handler as any).prefixToCommand.set('comp-fail', mockCommand);

      const mockInteraction = {
        customId: 'comp-fail::action::123',
        isStringSelectMenu: () => false,
        isButton: () => true,
        reply: vi.fn().mockRejectedValue(new Error('Interaction has already been acknowledged.')),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ButtonInteraction;

      await expect(handler.handleComponentInteraction(mockInteraction)).resolves.toBeUndefined();
    });

    it('sends an ephemeral followUp (never editReply) when an acked select handler throws', async () => {
      const mockCommand: Command = {
        data: {
          name: 'select-fail',
          description: 'Failing acked select command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        handleSelectMenu: vi
          .fn()
          .mockImplementation(async (interaction: StringSelectMenuInteraction) => {
            await ackUpdate(interaction);
            throw new Error('handler failed after ack');
          }),
        componentPrefixes: ['select-fail'],
      };

      handler.getCommands().set('select-fail', mockCommand);
      (handler as any).prefixToCommand.set('select-fail', mockCommand);

      const interaction = {
        customId: 'select-fail::batch-select::0',
        isStringSelectMenu: () => true,
        isButton: () => false,
        deferred: false,
        replied: false,
        deferUpdate: vi.fn(),
        reply: vi.fn().mockResolvedValue(undefined),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
      };
      interaction.deferUpdate.mockImplementation(async () => {
        interaction.deferred = true;
      });
      const mockInteraction = interaction as unknown as StringSelectMenuInteraction;

      await expect(handler.handleComponentInteraction(mockInteraction)).resolves.toBeUndefined();
      expect(interaction.followUp).toHaveBeenCalledTimes(1);
      expect(interaction.followUp).toHaveBeenCalledWith({
        content: renderSpec(CATALOG.error.interactionFailed()),
        flags: MessageFlags.Ephemeral,
      });
      expect(interaction.editReply).not.toHaveBeenCalled();
      expect(interaction.reply).not.toHaveBeenCalled();
    });

    it('answers a confirmation click nobody waits on with "no longer active", never "Unknown interaction!"', async () => {
      const mockInteraction = {
        customId: 'confirm-wait::confirm::no-one-waits',
        isStringSelectMenu: () => false,
        isButton: () => true,
        reply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ButtonInteraction;

      await handler.handleComponentInteraction(mockInteraction);

      expect(mockInteraction.reply).toHaveBeenCalledTimes(1);
      expect(mockInteraction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('no longer active') })
      );
      expect(mockInteraction.reply).not.toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Unknown interaction') })
      );
    });

    it('still routes an ordinary command button to its handler', async () => {
      const handleButton = vi.fn().mockResolvedValue(undefined);
      const mockCommand: Command = {
        data: {
          name: 'button-ok',
          description: 'Command with a button handler',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        handleButton,
        componentPrefixes: ['button-ok'],
      };

      handler.getCommands().set('button-ok', mockCommand);
      (handler as any).prefixToCommand.set('button-ok', mockCommand);

      const mockInteraction = {
        customId: 'button-ok::action::1',
        isStringSelectMenu: () => false,
        isButton: () => true,
        reply: vi.fn(),
        followUp: vi.fn(),
        replied: false,
        deferred: false,
      } as unknown as ButtonInteraction;

      await handler.handleComponentInteraction(mockInteraction);

      expect(handleButton).toHaveBeenCalledWith(mockInteraction);
      expect(mockInteraction.reply).not.toHaveBeenCalled();
    });
  });

  describe('getCommands', () => {
    it('should return commands collection', () => {
      const commands = handler.getCommands();

      expect(commands).toBeInstanceOf(Collection);
    });

    it('should return same collection instance', () => {
      const commands1 = handler.getCommands();
      const commands2 = handler.getCommands();

      expect(commands1).toBe(commands2);
    });

    it('should reflect added commands', () => {
      const mockCommand: Command = {
        data: {
          name: 'test',
          description: 'Test',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
      };

      handler.getCommands().set('test', mockCommand);

      expect(handler.getCommands().has('test')).toBe(true);
      expect(handler.getCommands().get('test')).toBe(mockCommand);
    });
  });

  describe('handleAutocomplete', () => {
    it('should respond with empty array for unknown command', async () => {
      const mockInteraction = {
        commandName: 'unknown',
        respond: vi.fn().mockResolvedValue(undefined),
      } as unknown as AutocompleteInteraction;

      await handler.handleAutocomplete(mockInteraction);

      expect(mockInteraction.respond).toHaveBeenCalledWith([]);
    });

    it('should respond with empty array when command has no autocomplete handler', async () => {
      const mockCommand: Command = {
        data: {
          name: 'test',
          description: 'Test command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        // No autocomplete handler
      };

      handler.getCommands().set('test', mockCommand);

      const mockInteraction = {
        commandName: 'test',
        respond: vi.fn().mockResolvedValue(undefined),
      } as unknown as AutocompleteInteraction;

      await handler.handleAutocomplete(mockInteraction);

      expect(mockInteraction.respond).toHaveBeenCalledWith([]);
    });

    it('should call autocomplete handler when defined', async () => {
      const mockAutocomplete = vi.fn().mockResolvedValue(undefined);
      const mockCommand: Command = {
        data: {
          name: 'test',
          description: 'Test command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        autocomplete: mockAutocomplete,
      };

      handler.getCommands().set('test', mockCommand);

      const mockInteraction = {
        commandName: 'test',
        respond: vi.fn().mockResolvedValue(undefined),
      } as unknown as AutocompleteInteraction;

      await handler.handleAutocomplete(mockInteraction);

      expect(mockAutocomplete).toHaveBeenCalledWith(mockInteraction);
    });

    it('should respond with empty array on autocomplete error', async () => {
      const mockAutocomplete = vi.fn().mockRejectedValue(new Error('Autocomplete failed'));
      const mockCommand: Command = {
        data: {
          name: 'test',
          description: 'Test command',
        } as unknown as SlashCommandBuilder,
        execute: vi.fn(),
        autocomplete: mockAutocomplete,
      };

      handler.getCommands().set('test', mockCommand);

      const mockInteraction = {
        commandName: 'test',
        respond: vi.fn().mockResolvedValue(undefined),
      } as unknown as AutocompleteInteraction;

      await handler.handleAutocomplete(mockInteraction);

      expect(mockInteraction.respond).toHaveBeenCalledWith([]);
    });
  });

  describe('handleContextMenuCommand', () => {
    interface MockContextMenuInteraction {
      commandName: string;
      deferred: boolean;
      replied: boolean;
      reply: ReturnType<typeof vi.fn>;
      deferReply: ReturnType<typeof vi.fn>;
      editReply: ReturnType<typeof vi.fn>;
      followUp: ReturnType<typeof vi.fn>;
      user: { id: string };
      guildId: string | null;
      channel: null;
    }

    function makeContextMenuInteraction(commandName: string): MockContextMenuInteraction {
      const interaction: MockContextMenuInteraction = {
        commandName,
        deferred: false,
        replied: false,
        reply: vi.fn().mockResolvedValue(undefined),
        deferReply: vi.fn().mockImplementation(() => {
          interaction.deferred = true;
          return Promise.resolve(undefined);
        }),
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
        user: { id: 'user-1' },
        guildId: null,
        channel: null,
      };
      return interaction;
    }

    it('replies ephemeral for an unknown context-menu command without deferring', async () => {
      const interaction = makeContextMenuInteraction('Not Registered');

      await handler.handleContextMenuCommand(interaction as never);

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'Unknown command!' })
      );
      expect(interaction.deferReply).not.toHaveBeenCalled();
    });

    it('defers EPHEMERAL before executing (dispatcher owns the ack)', async () => {
      const execute = vi.fn().mockImplementation((i: MockContextMenuInteraction) => {
        // Seam: by the time the handler runs, the interaction is acked
        expect(i.deferred).toBe(true);
        return Promise.resolve(undefined);
      });
      handler.getContextMenuCommands().set('Inspect Message', {
        data: { name: 'Inspect Message' } as never,
        execute: execute as never,
      });
      const interaction = makeContextMenuInteraction('Inspect Message');

      await handler.handleContextMenuCommand(interaction as never);

      expect(interaction.deferReply).toHaveBeenCalled();
      expect(execute).toHaveBeenCalledWith(interaction);
    });

    it('emits nothing and does not run the command when the defer itself fails', async () => {
      const execute = vi.fn().mockResolvedValue(undefined);
      handler.getContextMenuCommands().set('Inspect Message', {
        data: { name: 'Inspect Message' } as never,
        execute: execute as never,
      });
      const interaction = makeContextMenuInteraction('Inspect Message');
      interaction.deferReply.mockRejectedValue(new Error('Unknown interaction'));

      await handler.handleContextMenuCommand(interaction as never);

      expect(execute).not.toHaveBeenCalled();
      expect(mockEmitCommandEvent).not.toHaveBeenCalled();
    });

    it('routes an InfraError from execute to the transient copy via the deferred ack', async () => {
      handler.getContextMenuCommands().set('Inspect Message', {
        data: { name: 'Inspect Message' } as never,
        execute: vi
          .fn()
          .mockRejectedValue(
            new InfraError({ ok: false, kind: 'timeout', error: 'timed out', status: 0 })
          ) as never,
      });
      const interaction = makeContextMenuInteraction('Inspect Message');

      await handler.handleContextMenuCommand(interaction as never);

      // deferred → the error lands via editReply, with the transient shape
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("Couldn't reach the server") })
      );
    });

    it('routes a generic execute failure to the command-failed copy', async () => {
      handler.getContextMenuCommands().set('Inspect Message', {
        data: { name: 'Inspect Message' } as never,
        execute: vi.fn().mockRejectedValue(new Error('boom')) as never,
      });
      const interaction = makeContextMenuInteraction('Inspect Message');

      await handler.handleContextMenuCommand(interaction as never);

      const { content } = interaction.editReply.mock.calls[0][0] as { content: string };
      expect(content.length).toBeGreaterThan(0);
      expect(content).not.toContain("Couldn't reach the server");
    });

    it("still replies with an error when a deferralMode 'modal' command throws before showModal", async () => {
      handler.getContextMenuCommands().set('Edit Thing', {
        data: { name: 'Edit Thing' } as never,
        deferralMode: 'modal',
        execute: vi.fn().mockRejectedValue(new Error('boom before showModal')) as never,
      });
      const interaction = makeContextMenuInteraction('Edit Thing');

      await handler.handleContextMenuCommand(interaction as never);

      expect(interaction.deferReply).not.toHaveBeenCalled();
      const replyCalls = [...interaction.reply.mock.calls, ...interaction.editReply.mock.calls];
      expect(replyCalls).toHaveLength(1);
      const { content } = replyCalls[0][0] as { content: string };
      expect(content.length).toBeGreaterThan(0);
    });

    it('emits an ok telemetry event with the bare command name on success', async () => {
      handler.getContextMenuCommands().set('Inspect Message', {
        data: { name: 'Inspect Message' } as never,
        execute: vi.fn().mockResolvedValue(undefined) as never,
      });
      const interaction = makeContextMenuInteraction('Inspect Message');

      await handler.handleContextMenuCommand(interaction as never);

      expect(mockEmitCommandEvent).toHaveBeenCalledTimes(1);
      const event = mockEmitCommandEvent.mock.calls[0][0] as Record<string, unknown>;
      expect(event).toMatchObject({ command: 'Inspect Message', outcome: 'ok', userId: 'user-1' });
    });

    it('emits a system_error telemetry event with the constructor-name error code on failure', async () => {
      handler.getContextMenuCommands().set('Inspect Message', {
        data: { name: 'Inspect Message' } as never,
        execute: vi.fn().mockRejectedValue(new TypeError('boom')) as never,
      });
      const interaction = makeContextMenuInteraction('Inspect Message');

      await handler.handleContextMenuCommand(interaction as never);

      expect(mockEmitCommandEvent).toHaveBeenCalledTimes(1);
      const event = mockEmitCommandEvent.mock.calls[0][0] as Record<string, unknown>;
      expect(event.outcome).toBe('system_error');
      expect(event.errorCode).toBe('TypeError');
    });

    it('reports the system_error to the owner-channel reporter', async () => {
      handler.getContextMenuCommands().set('Inspect Message', {
        data: { name: 'Inspect Message' } as never,
        execute: vi.fn().mockRejectedValue(new TypeError('boom')) as never,
      });
      const interaction = makeContextMenuInteraction('Inspect Message');

      await handler.handleContextMenuCommand(interaction as never);

      expect(mockReportError).toHaveBeenCalledTimes(1);
      const report = mockReportError.mock.calls[0][0] as Record<string, unknown>;
      expect(report).toMatchObject({
        source: 'command',
        errorCode: 'TypeError',
        command: 'Inspect Message',
      });
      expect(typeof report.latencyMs).toBe('number');
    });

    it('does NOT report to the owner-channel reporter on success', async () => {
      handler.getContextMenuCommands().set('Inspect Message', {
        data: { name: 'Inspect Message' } as never,
        execute: vi.fn().mockResolvedValue(undefined) as never,
      });
      const interaction = makeContextMenuInteraction('Inspect Message');

      await handler.handleContextMenuCommand(interaction as never);

      expect(mockReportError).not.toHaveBeenCalled();
    });

    it('rejects a context-menu module exporting unknown properties (typo detection)', () => {
      const load = (
        handler as unknown as {
          loadContextMenuCommand: (def: unknown, filePath: string, commandsPath: string) => void;
        }
      ).loadContextMenuCommand.bind(handler);

      expect(() =>
        load(
          {
            data: { name: 'Inspect Message' },
            execute: vi.fn(),
            handleButton: vi.fn(),
          },
          '/commands/inspectMessage.ts',
          '/commands'
        )
      ).toThrow(/unknown property "handleButton"/);
    });

    describe('modal-mode commands', () => {
      const load = (def: unknown) =>
        (
          handler as unknown as {
            loadContextMenuCommand: (d: unknown, filePath: string, commandsPath: string) => void;
          }
        ).loadContextMenuCommand(def, '/commands/modalMenu.ts', '/commands');

      it('does not defer a modal-mode command, while a default command is still deferred', async () => {
        const execute = vi.fn().mockResolvedValue(undefined);
        load({
          data: { name: 'Modal Menu' },
          execute,
          deferralMode: 'modal',
          handleModal: vi.fn(),
          modalPrefix: 'modal-menu',
        });
        handler.getContextMenuCommands().set('Plain Menu', {
          data: { name: 'Plain Menu' } as never,
          execute: vi.fn().mockResolvedValue(undefined) as never,
        });
        const modalInteraction = makeContextMenuInteraction('Modal Menu');
        const plainInteraction = makeContextMenuInteraction('Plain Menu');

        await handler.handleContextMenuCommand(modalInteraction as never);
        await handler.handleContextMenuCommand(plainInteraction as never);

        expect(modalInteraction.deferReply).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledWith(modalInteraction);
        expect(plainInteraction.deferReply).toHaveBeenCalled();
      });

      it('routes a modal submit on the registered prefix to handleModal', async () => {
        const handleModal = vi.fn().mockResolvedValue(undefined);
        load({
          data: { name: 'Modal Menu' },
          execute: vi.fn(),
          deferralMode: 'modal',
          handleModal,
          modalPrefix: 'modal-menu',
        });
        const submit = { customId: 'modal-menu::submit::1::2', reply: vi.fn() };

        await handler.handleModalInteraction(submit as never);

        expect(handleModal).toHaveBeenCalledWith(submit);
        expect(submit.reply).not.toHaveBeenCalled();
      });

      it('rejects modal mode without handleModal and modalPrefix', () => {
        expect(() =>
          load({ data: { name: 'Modal Menu' }, execute: vi.fn(), deferralMode: 'modal' })
        ).toThrow(/lacks handleModal\/modalPrefix/);
      });

      it('rejects a prefix already claimed by a slash command', () => {
        (handler as any).prefixToCommand.set('taken', {
          data: { name: 'slash-owner' },
        });

        expect(() =>
          load({
            data: { name: 'Modal Menu' },
            execute: vi.fn(),
            deferralMode: 'modal',
            handleModal: vi.fn(),
            modalPrefix: 'taken',
          })
        ).toThrow(/Prefix collision: 'taken' is already registered to 'slash-owner'/);
      });

      it('rejects a later slash command claiming a context-menu modal prefix', () => {
        load({
          data: { name: 'Modal Menu' },
          execute: vi.fn(),
          deferralMode: 'modal',
          handleModal: vi.fn(),
          modalPrefix: 'modal-menu',
        });

        expect(() =>
          (
            handler as unknown as {
              registerPrefix: (p: string, c: unknown) => void;
            }
          ).registerPrefix('modal-menu', { data: { name: 'later-slash' } })
        ).toThrow(/already registered to context-menu command 'Modal Menu'/);
      });

      it('does not defer a deferralMode "none" context-menu command', async () => {
        const execute = vi.fn().mockResolvedValue(undefined);
        load({
          data: { name: 'Manual Ack Menu' },
          execute,
          deferralMode: 'none',
        });
        const interaction = makeContextMenuInteraction('Manual Ack Menu');

        await handler.handleContextMenuCommand(interaction as never);

        expect(interaction.deferReply).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledWith(interaction);
      });

      it('defers publicly without ephemeral flag for deferralMode "public"', async () => {
        const execute = vi.fn().mockResolvedValue(undefined);
        load({
          data: { name: 'Public Menu' },
          execute,
          deferralMode: 'public',
        });
        const interaction = makeContextMenuInteraction('Public Menu');

        await handler.handleContextMenuCommand(interaction as never);

        expect(interaction.deferReply).toHaveBeenCalledTimes(1);
        expect(interaction.deferReply).toHaveBeenCalledWith();
        expect(execute).toHaveBeenCalledWith(interaction);
      });

      it('preserves userInstallable when loading a context-menu command', () => {
        load({
          data: { name: 'Installable Menu' },
          execute: vi.fn(),
          userInstallable: true,
        });

        expect(handler.getContextMenuCommands().get('Installable Menu')?.userInstallable).toBe(
          true
        );
      });
    });
  });
});
