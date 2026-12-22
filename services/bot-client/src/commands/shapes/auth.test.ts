/**
 * Tests for Shapes Auth Subcommand
 *
 * Auth now just shows instruction embed + buttons, then returns.
 * Button handling (continue → modal, cancel) is in interactionHandlers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TextInputStyle, MessageFlags } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import { handleAuth, buildAuthModal } from './auth.js';
import type { ModalCommandContext } from '../../utils/commandContext/types.js';

// Mock common-types
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

describe('handleAuth', () => {
  const mockReply = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
  });

  function createMockContext(): ModalCommandContext {
    const mockInteraction = {
      user: { id: '123456789' },
      client: { user: { username: 'TestBot' } },
    } as unknown as ChatInputCommandInteraction;

    mockReply.mockResolvedValue(undefined);

    return {
      interaction: mockInteraction,
      user: mockInteraction.user,
      guild: null,
      member: null,
      channel: null,
      channelId: 'channel-123',
      guildId: null,
      commandName: 'shapes',
      showModal: vi.fn(),
      reply: mockReply,
      deferReply: vi.fn(),
      getOption: vi.fn(),
      getRequiredOption: vi.fn(),
      getSubcommand: vi.fn().mockReturnValue('auth'),
      getSubcommandGroup: vi.fn().mockReturnValue(null),
    } as unknown as ModalCommandContext;
  }

  it('should reply with instruction embed and buttons', async () => {
    const context = createMockContext();
    await handleAuth(context);

    expect(mockReply).toHaveBeenCalledTimes(1);
    const replyArgs = mockReply.mock.calls[0][0];

    // Ephemeral
    expect(replyArgs.flags).toBe(MessageFlags.Ephemeral);

    // Has embed with instructions
    expect(replyArgs.embeds).toHaveLength(1);
    const embed = replyArgs.embeds[0];
    expect(embed.data.title).toBe('Shapes.inc Authentication');
    expect(embed.data.description).toContain('Developer Tools');
    expect(embed.data.description).toContain('Application');
    expect(embed.data.description).toContain('__Secure-better-auth.session_token');
    // Domain distinction must remain in the instructions (talk.shapes.inc is
    // a separate auth instance and cookies from it will not work)
    expect(embed.data.description).toContain('talk.shapes.inc');
  });

  it('should use correct custom IDs for buttons', async () => {
    const context = createMockContext();
    await handleAuth(context);

    const replyArgs = mockReply.mock.calls[0][0];
    const buttons = replyArgs.components[0].components;
    expect(buttons).toHaveLength(2);

    // Continue button uses shapes:: prefix
    expect(buttons[0].data.custom_id).toBe('shapes::auth-continue');
    // Cancel button uses shapes:: prefix
    expect(buttons[1].data.custom_id).toBe('shapes::auth-cancel');
  });

  it('should include bot name in instruction text', async () => {
    const context = createMockContext();
    await handleAuth(context);

    const embed = mockReply.mock.calls[0][0].embeds[0];
    expect(embed.data.description).toContain('TestBot');
  });

  it('escapes markdown in the bot name in instruction text', async () => {
    const context = createMockContext();
    (context.interaction as unknown as { client: { user: { username: string } } }).client.user = {
      username: 'Test*Bot',
    };
    await handleAuth(context);

    const embed = mockReply.mock.calls[0][0].embeds[0];
    expect(embed.data.description).toContain('Test\\*Bot');
    expect(embed.data.description).not.toContain('Test*Bot');
  });
});

describe('buildAuthModal', () => {
  it('should build modal with correct custom ID', () => {
    const modal = buildAuthModal();
    expect(modal.data.custom_id).toBe('shapes::auth');
    expect(modal.data.title).toBe('Shapes.inc Authentication');
  });

  it('should have a single required text input for the Better Auth cookie value', () => {
    const json = buildAuthModal().toJSON();
    expect(json.components).toHaveLength(1);

    const label = json.components[0] as {
      description?: string;
      component?: Record<string, unknown>;
    };
    // The subdomain gotcha rides as inline Label docs (D15)
    expect(label.description).toContain('talk.shapes.inc');

    const input = label.component as Record<string, unknown>;
    expect(input.custom_id).toBe('cookieValue');
    expect(input.style).toBe(TextInputStyle.Paragraph);
    expect(input.required).toBe(true);
    // Must align with parser's SHAPES_TOKEN_MIN_LENGTH so the UI gate
    // and the parse-time check agree on the same minimum.
    expect(input.min_length).toBe(32);
    expect(input.max_length).toBe(4000);
  });
});
