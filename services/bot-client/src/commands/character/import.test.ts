/**
 * Tests for Character Import Subcommand
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { EmbedBuilder } from 'discord.js';
import type { Attachment, ButtonInteraction } from 'discord.js';
import { handleImport, CHARACTER_JSON_TEMPLATE, REQUIRED_IMPORT_FIELDS } from './import.js';
import { settleConfirmation } from '../../utils/confirmation/askConfirmation.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import {
  PersonalityCreateSchema,
  PersonalityUpdateSchema,
} from '@tzurot/common-types/schemas/api/personality';

// Mock dependencies
const { mockNormalizeSlug } = vi.hoisted(() => ({
  // Default: passthrough (bot owner behavior). Tests override for non-owner scenarios.
  mockNormalizeSlug: vi.fn((slug: string, _userId: string, _username: string) => slug),
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: vi.fn().mockReturnValue(true),
  };
});

vi.mock('@tzurot/common-types/utils/slugUtils', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/slugUtils')>(
    '@tzurot/common-types/utils/slugUtils'
  );
  return {
    ...actual,
    normalizeSlugForUser: mockNormalizeSlug,
  };
});

interface StubUserClient {
  getPersonality: ReturnType<typeof vi.fn>;
  createPersonality: ReturnType<typeof vi.fn>;
  updatePersonality: ReturnType<typeof vi.fn>;
}

const stub: StubUserClient = {
  getPersonality: vi.fn(),
  createPersonality: vi.fn(),
  updatePersonality: vi.fn(),
};

vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: vi.fn(() => ({
    userClient: stub as unknown as import('@tzurot/clients').UserClient,
  })),
}));

// Mock global fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

/**
 * Create a mock interaction for testing
 * @param fileAttachment - Override for the required JSON file attachment
 * @param avatarAttachment - Override for the optional avatar attachment (defaults to null)
 */
function createMockContext(
  fileAttachment?: Partial<Attachment>,
  avatarAttachment: Partial<Attachment> | null = null,
  voiceAttachment: Partial<Attachment> | null = null
): Parameters<typeof handleImport>[0] {
  const defaultFileAttachment: Attachment = {
    id: 'attachment-123',
    name: 'character.json',
    url: 'https://cdn.discordapp.com/attachments/123/456/character.json',
    contentType: 'application/json',
    size: 1024,
    proxyURL: 'https://media.discordapp.net/attachments/123/456/character.json',
    height: null,
    width: null,
    ephemeral: false,
    description: null,
    duration: null,
    waveform: null,
    flags: { bitfield: 0 } as any,
    title: null,
    spoiler: false,
    toJSON: () => ({}),
    ...fileAttachment,
  } as Attachment;

  const avatarAttachmentData = avatarAttachment
    ? ({
        id: 'avatar-attachment-123',
        name: 'avatar.png',
        url: 'https://cdn.discordapp.com/attachments/123/456/avatar.png',
        contentType: 'image/png',
        size: 1024,
        proxyURL: 'https://media.discordapp.net/attachments/123/456/avatar.png',
        height: 256,
        width: 256,
        ephemeral: false,
        description: null,
        duration: null,
        waveform: null,
        flags: { bitfield: 0 } as any,
        title: null,
        spoiler: false,
        toJSON: () => ({}),
        ...avatarAttachment,
      } as Attachment)
    : null;

  const voiceAttachmentData = voiceAttachment
    ? ({
        id: 'voice-attachment-123',
        name: 'voice.wav',
        url: 'https://cdn.discordapp.com/attachments/123/456/voice.wav',
        contentType: 'audio/wav',
        size: 1024,
        proxyURL: 'https://media.discordapp.net/attachments/123/456/voice.wav',
        height: null,
        width: null,
        ephemeral: false,
        description: null,
        duration: null,
        waveform: null,
        flags: { bitfield: 0 } as any,
        title: null,
        spoiler: false,
        toJSON: () => ({}),
        ...voiceAttachment,
      } as Attachment)
    : null;

  return {
    user: { id: 'owner-123', username: 'testowner' },
    editReply: vi.fn().mockResolvedValue(undefined),
    interaction: {
      options: {
        getAttachment: vi.fn().mockImplementation((name: string, _required?: boolean) => {
          if (name === 'file') return defaultFileAttachment;
          if (name === 'image') return avatarAttachmentData;
          if (name === 'audio') return voiceAttachmentData;
          return null;
        }),
      },
    },
  } as unknown as Parameters<typeof handleImport>[0];
}

/**
 * Create valid character JSON data
 */
function createValidCharacterData(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    name: 'Test Character',
    slug: 'test-character',
    characterInfo: 'A test character for import testing',
    personalityTraits: 'Curious, helpful, friendly',
    ...overrides,
  };
}

/**
 * Stub the typed client for the create scenario (character doesn't exist)
 * First call (getPersonality) returns 404, second (createPersonality) succeeds
 */
function mockCreateScenario(createResponse: {
  ok: boolean;
  kind?: string;
  data?: unknown;
  error?: string;
  status?: number;
}) {
  stub.getPersonality.mockResolvedValueOnce({ ok: false, error: 'Not found', status: 404 });
  stub.createPersonality.mockResolvedValueOnce(createResponse);
}

/**
 * Stub the typed client for the update scenario (character exists and user owns it)
 */
function mockUpdateScenario(
  canEdit: boolean,
  updateResponse?: { ok: boolean; kind?: string; data?: unknown; error?: string; status?: number }
) {
  const getResponse = {
    ok: true,
    data: {
      personality: { id: 'existing-id', name: 'Stored Name', displayName: 'Stored Display' },
      canEdit,
    },
  };
  stub.getPersonality.mockResolvedValueOnce(getResponse);
  if (updateResponse) {
    stub.updatePersonality.mockResolvedValueOnce(updateResponse);
  }
}

/** A click on the replace confirmation: a button stand-in whose ack can be made to fail. */
interface ClickStub {
  customId: string;
  user: { id: string };
  reply: Mock;
  update: Mock;
}

function makeClick(action: 'confirm' | 'cancel', ackFails = false): ClickStub {
  return {
    customId: action,
    user: { id: 'owner-123' },
    reply: vi.fn().mockResolvedValue(undefined),
    update: ackFails
      ? vi.fn().mockRejectedValue(new Error('ack failed'))
      : vi.fn().mockResolvedValue(undefined),
  };
}

/**
 * Answer every confirmation this context posts with `click`. The click reaches
 * the real confirmation wait while the confirmation is being posted, the way
 * the router delivers it. `onPosted` runs at the post, before the click.
 * Without a click the confirmation is left unanswered (for timeouts).
 */
function answerConfirmationWith(
  context: Parameters<typeof handleImport>[0],
  click: ClickStub | undefined,
  onPosted?: () => void
): void {
  (context.editReply as Mock).mockImplementation(async (payload: unknown) => {
    const embeds = (payload as { embeds?: unknown[] } | null)?.embeds;
    const components = (payload as { components?: unknown[] } | null)?.components;
    if (Array.isArray(embeds) && Array.isArray(components) && components.length > 0) {
      onPosted?.();
      if (click !== undefined) {
        const row = (
          components[0] as { toJSON(): { components: Array<{ custom_id: string }> } }
        ).toJSON();
        const postedId = row.components
          .map(component => component.custom_id)
          .find(id => id.split('::')[1] === click.customId);
        if (postedId === undefined) {
          throw new Error(`no posted button for ${click.customId}`);
        }
        await settleConfirmation({ ...click, customId: postedId } as unknown as ButtonInteraction);
      }
    }
    return undefined;
  });
}

/** Answer the replace confirmation with a confirm click (the update-path default). */
function confirmFirst(context: Parameters<typeof handleImport>[0]): void {
  answerConfirmationWith(context, makeClick('confirm'));
}

/** The last reply the context received (the confirmation, then the result). */
function lastReply(context: Parameters<typeof handleImport>[0]): unknown {
  return (context.editReply as Mock).mock.lastCall?.[0];
}

describe('Character Import Constants', () => {
  describe('CHARACTER_JSON_TEMPLATE', () => {
    it('should be a valid JSON string', () => {
      expect(() => JSON.parse(CHARACTER_JSON_TEMPLATE)).not.toThrow();
    });

    it('should include all required fields', () => {
      const template = JSON.parse(CHARACTER_JSON_TEMPLATE);
      expect(template).toHaveProperty('name');
      expect(template).toHaveProperty('slug');
      expect(template).toHaveProperty('characterInfo');
      expect(template).toHaveProperty('personalityTraits');
    });

    it('should include optional fields', () => {
      const template = JSON.parse(CHARACTER_JSON_TEMPLATE);
      expect(template).toHaveProperty('displayName');
      expect(template).toHaveProperty('isPublic');
      expect(template).toHaveProperty('personalityTone');
      expect(template).toHaveProperty('personalityAge');
      expect(template).toHaveProperty('personalityAppearance');
      expect(template).toHaveProperty('personalityLikes');
      expect(template).toHaveProperty('personalityDislikes');
      expect(template).toHaveProperty('conversationalGoals');
      expect(template).toHaveProperty('conversationalExamples');
      expect(template).toHaveProperty('errorMessage');
      expect(template).toHaveProperty('tags');
      // avatarData is NOT in template - avatars are uploaded as separate image attachments
    });

    it('should have isPublic defaulting to false in template', () => {
      const template = JSON.parse(CHARACTER_JSON_TEMPLATE);
      expect(template.isPublic).toBe(false);
    });
  });

  describe('REQUIRED_IMPORT_FIELDS', () => {
    it('should have exactly 4 required fields', () => {
      expect(REQUIRED_IMPORT_FIELDS).toHaveLength(4);
    });

    it('should include name, slug, characterInfo, and personalityTraits', () => {
      expect(REQUIRED_IMPORT_FIELDS).toContain('name');
      expect(REQUIRED_IMPORT_FIELDS).toContain('slug');
      expect(REQUIRED_IMPORT_FIELDS).toContain('characterInfo');
      expect(REQUIRED_IMPORT_FIELDS).toContain('personalityTraits');
    });
  });
});

describe('handleImport', () => {
  const mockConfig = {} as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    stub.getPersonality.mockReset();
    stub.createPersonality.mockReset();
    stub.updatePersonality.mockReset();
  });

  describe('basic flow', () => {
    // Note: deferReply is handled by top-level interactionCreate handler

    it('should allow any user to import (no owner check)', async () => {
      const context = createMockContext();
      // Override user ID to a non-owner user
      (context.user as any).id = 'regular-user-456';
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      // Should proceed to call API (not blocked)
      expect(stub.getPersonality).toHaveBeenCalled();
    });
  });

  describe('file type validation', () => {
    it('should reject non-JSON files by content type', async () => {
      const context = createMockContext({
        contentType: 'text/plain',
        name: 'character.txt',
      });

      await handleImport(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith(
        expect.stringContaining('❌ File must be a JSON file (.json)')
      );
    });

    it('should accept files with .json extension even without content type', async () => {
      const context = createMockContext({
        contentType: undefined,
        name: 'character.json',
      });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(mockFetch).toHaveBeenCalled();
    });

    it('should accept files with application/json content type', async () => {
      const context = createMockContext({
        contentType: 'application/json',
        name: 'data.json',
      });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(mockFetch).toHaveBeenCalled();
    });
  });

  describe('CDN URL validation', () => {
    it('should reject character file URLs not on the Discord CDN', async () => {
      const context = createMockContext({
        url: 'https://evil.example.com/malicious.json',
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('❌ Invalid file URL.');
      expect(mockFetch).not.toHaveBeenCalled();
      expect(stub.getPersonality).not.toHaveBeenCalled();
      expect(stub.createPersonality).not.toHaveBeenCalled();
      expect(stub.updatePersonality).not.toHaveBeenCalled();
    });

    it('should reject avatar URLs not on the Discord CDN', async () => {
      // File URL passes the guard; avatar URL fails — pins the second guard inside processAvatarDownload.
      const context = createMockContext(undefined, {
        url: 'https://evil.example.com/malicious.png',
      });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('❌ Invalid attachment URL.');
    });
  });

  describe('file size validation', () => {
    it('should reject files larger than AVATAR_SIZE limit', async () => {
      const context = createMockContext({
        size: DISCORD_LIMITS.AVATAR_SIZE + 1,
      });

      await handleImport(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith(
        expect.stringContaining('❌ File is too large (max 10MB)')
      );
    });

    it('should accept files within size limit', async () => {
      const context = createMockContext({
        size: DISCORD_LIMITS.AVATAR_SIZE - 1000,
      });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(mockFetch).toHaveBeenCalled();
    });
  });

  describe('JSON download and parsing', () => {
    it('should show error with template when fetch fails', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: false,
        status: 404,
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('❌ Failed to parse JSON file');
      expect(editReplyArg).toContain('/character template');
    });

    it('should show error with template when JSON is invalid', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve('not valid json { broken'),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('❌ Failed to parse JSON file');
      expect(editReplyArg).toContain('/character template');
    });
  });

  describe('required field validation', () => {
    it('should show error with template when name is missing', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              slug: 'test',
              characterInfo: 'info',
              personalityTraits: 'traits',
            })
          ),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('❌ Missing required fields: name');
      expect(editReplyArg).toContain('/character template');
    });

    it('should list all missing fields', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify({})),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('name');
      expect(editReplyArg).toContain('slug');
      expect(editReplyArg).toContain('characterInfo');
      expect(editReplyArg).toContain('personalityTraits');
    });

    it('should treat empty string as missing', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              name: '',
              slug: 'test',
              characterInfo: 'info',
              personalityTraits: 'traits',
            })
          ),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('❌ Missing required fields: name');
    });

    it('should treat null as missing', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              name: null,
              slug: 'test',
              characterInfo: 'info',
              personalityTraits: 'traits',
            })
          ),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('❌ Missing required fields: name');
    });
  });

  describe('slug format validation', () => {
    it('should reject slugs with uppercase letters', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              createValidCharacterData({
                slug: 'Test-Character',
              })
            )
          ),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('❌ Invalid slug format');
      expect(editReplyArg).toContain('lowercase letters, numbers, and hyphens');
    });

    it('should reject a too-short slug with the friendly length message', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData({ slug: 'ab' }))),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0] as string;
      expect(editReplyArg).toContain('3–50 characters');
    });

    it('should reject a too-long slug with the friendly length message', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(JSON.stringify(createValidCharacterData({ slug: 'a'.repeat(60) }))),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0] as string;
      expect(editReplyArg).toContain('3–50 characters');
    });

    it('should reject digit-leading and all-hyphen slugs (leading-letter rule)', async () => {
      for (const badSlug of ['1test', '---']) {
        vi.clearAllMocks();
        const context = createMockContext();
        mockFetch.mockResolvedValue({
          ok: true,
          text: () => Promise.resolve(JSON.stringify(createValidCharacterData({ slug: badSlug }))),
        });

        await handleImport(context, mockConfig);

        const editReplyArg = (context.editReply as Mock).mock.calls[0][0] as string;
        expect(editReplyArg).toContain('❌ Invalid slug format');
        expect(editReplyArg).toContain('start with a letter');
      }
    });

    it('should reject slugs with spaces', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              createValidCharacterData({
                slug: 'test character',
              })
            )
          ),
      });

      await handleImport(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith(
        expect.stringContaining('❌ Invalid slug format')
      );
    });

    it('should reject slugs with special characters', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              createValidCharacterData({
                slug: 'test_character!',
              })
            )
          ),
      });

      await handleImport(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith(
        expect.stringContaining('❌ Invalid slug format')
      );
    });

    it('should suggest a corrected slug', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              createValidCharacterData({
                slug: 'Test Character',
              })
            )
          ),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('Example:');
      expect(editReplyArg).toContain('test-character');
    });

    it('should accept valid slugs with numbers and hyphens', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              createValidCharacterData({
                slug: 'test-character-123',
              })
            )
          ),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.getPersonality).toHaveBeenCalled();
    });
  });

  describe('API error handling', () => {
    it('should handle conflict when user does not own existing character', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      // Character exists but user doesn't own it
      mockUpdateScenario(false);

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('already exists');
      expect(editReplyArg).toContain("don't own it");
      expect(editReplyArg).toContain('test-character');
    });

    it('should handle other API errors during create', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({
        ok: false,
        kind: 'http',
        error: 'Internal server error',
        status: 500,
      });

      await handleImport(context, mockConfig);

      // The fail-arm's gateway message is surfaced via the classifier.
      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('Internal server error');
    });

    it('should truncate long error messages', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      const longError = 'x'.repeat(2000);
      mockCreateScenario({
        ok: false,
        error: longError,
        status: 400,
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg.length).toBeLessThan(longError.length);
    });
  });

  describe('successful import', () => {
    it('should send correct payload to API using user endpoint', async () => {
      const context = createMockContext();
      const characterData = createValidCharacterData({
        displayName: 'Test Display',
        personalityTone: 'friendly',
        personalityAge: '25',
      });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(characterData)),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Test Character',
          slug: 'test-character',
          // Absent in the JSON → private internals, the safe default.
          definitionPublic: false,
        })
      );
    });

    it('round-trips definitionPublic: true from the import JSON', async () => {
      const context = createMockContext();
      const characterData = createValidCharacterData({ definitionPublic: true });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(characterData)),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({ definitionPublic: true })
      );
    });

    it('forwards a tags array from the import JSON to the create payload', async () => {
      const context = createMockContext();
      const characterData = createValidCharacterData({ tags: ['fantasy', 'sci-fi'] });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(characterData)),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({ tags: ['fantasy', 'sci-fi'] })
      );
    });

    it('forwards tags on the update path when re-importing an existing character', async () => {
      const context = createMockContext();
      const characterData = createValidCharacterData({ tags: ['fantasy'] });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(characterData)),
      });
      mockUpdateScenario(true, { ok: true, data: { id: 'existing-id' } });
      confirmFirst(context);

      await handleImport(context, mockConfig);

      expect(stub.updatePersonality).toHaveBeenCalledWith(
        'test-character',
        expect.objectContaining({ tags: ['fantasy'] })
      );
    });

    it("carries an export's explicit clear forms through to the update payload", async () => {
      // The round-trip acceptance: /character export emits '' / [] for a
      // character whose optional fields are empty, and buildImportPayload maps
      // every optional field through `?? undefined`. '' and [] are not nullish
      // so they survive; null would be collapsed to "no change" and the
      // cleared state would silently fail to restore.
      const context = createMockContext();
      const exportedShape = createValidCharacterData({
        personalityTone: '',
        personalityLikes: '',
        errorMessage: '',
        tags: [],
      });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(exportedShape)),
      });
      mockUpdateScenario(true, { ok: true, data: { id: 'existing-id' } });
      confirmFirst(context);

      await handleImport(context, mockConfig);

      expect(stub.updatePersonality).toHaveBeenCalledWith(
        'test-character',
        expect.objectContaining({
          personalityTone: '',
          personalityLikes: '',
          errorMessage: '',
          tags: [],
        })
      );

      // ...and the gateway schema reads those forms as clears, which is what
      // makes the surviving values restore the empty state rather than pass
      // validation and do nothing.
      const sent = stub.updatePersonality.mock.calls[0][1] as Record<string, unknown>;
      const parsed = PersonalityUpdateSchema.parse(sent);
      expect(parsed.personalityTone).toBeNull();
      expect(parsed.personalityLikes).toBeNull();
      expect(parsed.errorMessage).toBeNull();
      expect(parsed.tags).toEqual([]);
    });

    it("carries an export's clear forms through the CREATE path too", async () => {
      // Re-importing an old export under a NEW slug validates against
      // PersonalityCreateSchema, not the update schema — a clear form that
      // worked on only one of the two would 400 half the restores.
      const context = createMockContext();
      const exportedShape = createValidCharacterData({
        personalityTone: '',
        errorMessage: '',
        tags: [],
      });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(exportedShape)),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({ personalityTone: '', errorMessage: '', tags: [] })
      );

      const sent = stub.createPersonality.mock.calls[0][0] as Record<string, unknown>;
      const parsed = PersonalityCreateSchema.parse(sent);
      expect(parsed.personalityTone).toBeNull();
      expect(parsed.errorMessage).toBeNull();
      expect(parsed.tags).toEqual([]);
    });

    it("omits a cleared field from the success embed's Imported Fields list", async () => {
      const context = createMockContext();
      const exportedShape = createValidCharacterData({ personalityTone: '', tags: [] });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(exportedShape)),
      });
      mockUpdateScenario(true, { ok: true, data: { id: 'existing-id' } });
      confirmFirst(context);

      await handleImport(context, mockConfig);

      const embed = lastReply(context) as {
        embeds: { data: { fields?: { name: string; value: string }[] } }[];
      };
      const importedFields = embed.embeds[0].data.fields?.find(
        f => f.name === 'Imported Fields'
      )?.value;
      expect(importedFields).toBeDefined();
      expect(importedFields).not.toContain('Tone');
      expect(importedFields).not.toContain('Tags');
    });

    it('surfaces the per-field validation list when the JSON fails the API schema', async () => {
      const context = createMockContext();
      // `name` is presence-checked earlier (truthy) but schema-rejected as non-string.
      const badData = { ...createValidCharacterData(), name: 12345 };
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(badData)),
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0] as string;
      expect(editReplyArg).toContain('Validation errors in import file');
      expect(editReplyArg).toContain('name');
      expect(stub.createPersonality).not.toHaveBeenCalled();
    });

    it('renders the download-failure line when the voice reference download dies', async () => {
      const context = createMockContext(undefined, null, {}); // voice attachment present
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('voice.wav')) {
          return Promise.reject(new Error('socket hang up'));
        }
        return Promise.resolve({
          ok: true,
          text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
        });
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0] as string;
      expect(editReplyArg).toContain('Failed to download the audio file');
      expect(stub.createPersonality).not.toHaveBeenCalled();
    });

    it('processes an attached voice reference into the create payload as a data URI', async () => {
      // The new voice-at-import path — mirrors the existing avatar option.
      const context = createMockContext(undefined, null, {}); // voice attachment present (audio/wav)
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('voice.wav')) {
          return Promise.resolve({
            ok: true,
            arrayBuffer: () => Promise.resolve(Buffer.from('fake-wav').buffer),
          });
        }
        return Promise.resolve({
          ok: true,
          text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
        });
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({
          voiceReferenceData: expect.stringMatching(/^data:audio\/wav;base64,/),
        })
      );
    });

    it('should include user ID in API call', async () => {
      // Auth model shift: user identity is now carried at the `clientsFor`
      // boundary (which binds the actor brand from `interaction.user.id` once
      // per request), not in the per-call payload. The typed client emits
      // `X-User-Id` headers from the bound actor — this test asserts only
      // that the create endpoint was hit; user-scoping is verified at the
      // `clientsFor` factory layer (see `gatewayClients.test.ts`).
      const context = createMockContext();
      (context.user as any).id = 'user-789';
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalled();
    });

    it('should show success embed with character name and slug', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith({
        embeds: expect.arrayContaining([expect.any(EmbedBuilder)]),
      });

      const embedArg = (context.editReply as Mock).mock.calls[0][0];
      const embed = embedArg.embeds[0];
      const json = embed.toJSON();
      expect(json.title).toBe('Character Imported Successfully');
      expect(json.description).toContain('Test Character');
      expect(json.description).toContain('test-character');
    });

    it('should list all imported fields in embed', async () => {
      const context = createMockContext();
      const fullCharacter = createValidCharacterData({
        displayName: 'Display',
        personalityTone: 'friendly',
        personalityAge: '25',
        personalityAppearance: 'Tall',
        personalityLikes: 'Music',
        personalityDislikes: 'Noise',
        conversationalGoals: 'Be helpful',
        conversationalExamples: 'Example',
        avatarData: 'base64data',
      });
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(fullCharacter)),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      const embedArg = (context.editReply as Mock).mock.calls[0][0];
      const embed = embedArg.embeds[0];
      const json = embed.toJSON();
      const fieldsField = json.fields?.find((f: any) => f.name === 'Imported Fields');
      expect(fieldsField?.value).toContain('Character Info');
      expect(fieldsField?.value).toContain('Personality Traits');
      expect(fieldsField?.value).toContain('Display Name');
      expect(fieldsField?.value).toContain('Tone');
      expect(fieldsField?.value).toContain('Age');
      expect(fieldsField?.value).toContain('Appearance');
      expect(fieldsField?.value).toContain('Likes');
      expect(fieldsField?.value).toContain('Dislikes');
      expect(fieldsField?.value).toContain('Conversational Goals');
      expect(fieldsField?.value).toContain('Conversational Examples');
      expect(fieldsField?.value).toContain('Avatar Data');
    });

    it('should only list fields that were actually provided', async () => {
      const context = createMockContext();
      // Minimal character with just required fields
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      const embedArg = (context.editReply as Mock).mock.calls[0][0];
      const embed = embedArg.embeds[0];
      const json = embed.toJSON();
      const fieldsField = json.fields?.find((f: any) => f.name === 'Imported Fields');
      expect(fieldsField?.value).toContain('Character Info');
      expect(fieldsField?.value).toContain('Personality Traits');
      expect(fieldsField?.value).not.toContain('Display Name');
      expect(fieldsField?.value).not.toContain('Avatar Data');
    });
  });

  describe('visibility handling', () => {
    it('should default to private (isPublic: false) when not specified', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({
          isPublic: false,
        })
      );

      const embedArg = (context.editReply as Mock).mock.calls[0][0];
      const json = embedArg.embeds[0].toJSON();
      expect(json.description).toContain('🔒 Private');
    });

    it('should use isPublic: true when specified in JSON', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              createValidCharacterData({
                isPublic: true,
              })
            )
          ),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({
          isPublic: true,
        })
      );

      const embedArg = (context.editReply as Mock).mock.calls[0][0];
      const json = embedArg.embeds[0].toJSON();
      expect(json.description).toContain('🌐 Public');
    });

    it('should use isPublic: false when explicitly set', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              createValidCharacterData({
                isPublic: false,
              })
            )
          ),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({
          isPublic: false,
        })
      );
    });

    it('should treat non-boolean isPublic values as false', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              createValidCharacterData({
                isPublic: 'yes', // String instead of boolean
              })
            )
          ),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({
          isPublic: false,
        })
      );
    });
  });

  describe('slug normalization for non-bot-owners', () => {
    beforeEach(() => {
      // Simulate non-bot-owner: normalizeSlugForUser appends username
      mockNormalizeSlug.mockImplementation(
        (slug: string, _userId: string, username: string) => `${slug}-${username}`
      );
    });

    afterEach(() => {
      // Restore passthrough (bot owner behavior)
      mockNormalizeSlug.mockImplementation((slug: string) => slug);
    });

    it('should append username to slug for non-bot-owners in API payload', async () => {
      const context = createMockContext();
      (context.user as any).id = 'regular-user-456';
      (context.user as any).username = 'cooluser';
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      // Verify the normalized slug is used in the POST payload
      expect(stub.createPersonality).toHaveBeenCalledWith(
        expect.objectContaining({
          slug: 'test-character-cooluser', // Username appended
        })
      );
    });

    it('should use normalized slug for existence check', async () => {
      const context = createMockContext();
      (context.user as any).id = 'regular-user-456';
      (context.user as any).username = 'testuser';
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      // First call should check with normalized slug
      expect(stub.getPersonality).toHaveBeenNthCalledWith(1, 'test-character-testuser');
    });

    it('should show normalized slug in success message', async () => {
      const context = createMockContext();
      (context.user as any).id = 'regular-user-456';
      (context.user as any).username = 'myuser';
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      const embedArg = (context.editReply as Mock).mock.calls[0][0];
      const embed = embedArg.embeds[0];
      const json = embed.toJSON();
      expect(json.description).toContain('test-character-myuser');
    });
  });

  describe('unexpected errors', () => {
    it('renders the outcome-uncertain shape when the create times out (fail-arm kind preserved)', async () => {
      // The saveCharacter fail-arm change's headline: an import timeout is
      // outcome-uncertain (the character may have been created) — never the
      // definitive "failed, try again".
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({
        ok: false,
        kind: 'timeout',
        error: 'Request timed out',
        status: 0,
      });

      await handleImport(context, mockConfig);

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0] as string;
      expect(editReplyArg).toContain('may still be applying');
      expect(editReplyArg).not.toMatch(/try again/i);
    });

    it('should handle unexpected exceptions gracefully', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      // Make the typed client throw an unexpected exception (not return error result)
      stub.getPersonality.mockRejectedValue(new Error('Unexpected network failure'));

      await handleImport(context, mockConfig);

      expect(context.editReply).toHaveBeenCalledWith(
        '❌ Failed to import the character. Please try again.'
      );
    });
  });

  describe('update existing character (upsert)', () => {
    it('should use PUT when character exists and user owns it', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockUpdateScenario(true, { ok: true, data: { id: 'existing-id' } });
      confirmFirst(context);

      await handleImport(context, mockConfig);

      // checkExistingCharacter must look up the right slug before updating
      expect(stub.getPersonality).toHaveBeenCalledWith('test-character');

      expect(stub.updatePersonality).toHaveBeenCalledWith(
        'test-character',
        expect.objectContaining({
          name: 'Test Character',
          slug: 'test-character',
        })
      );
    });

    it('should show "Updated" in success message when updating', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockUpdateScenario(true, { ok: true, data: { id: 'existing-id' } });
      confirmFirst(context);

      await handleImport(context, mockConfig);

      const embedArg = lastReply(context) as { embeds: EmbedBuilder[] };
      const embed = embedArg.embeds[0];
      const json = embed.toJSON();
      expect(json.title).toBe('Character Updated Successfully');
      expect(json.description).toContain('Updated character');
    });

    it('should reject update when user does not own the character', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockUpdateScenario(false); // canEdit: false, no second call

      await handleImport(context, mockConfig);

      // Should only make one call (GET), not try to update
      expect(stub.getPersonality).toHaveBeenCalledTimes(1);
      expect(stub.updatePersonality).not.toHaveBeenCalled();
      expect(stub.createPersonality).not.toHaveBeenCalled();

      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      expect(editReplyArg).toContain('already exists');
      expect(editReplyArg).toContain("don't own it");
    });

    it('should handle API errors during update', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockUpdateScenario(true, {
        ok: false,
        kind: 'http',
        error: 'Database error',
        status: 500,
      });
      confirmFirst(context);

      await handleImport(context, mockConfig);

      const editReplyArg = lastReply(context);
      expect(editReplyArg).toContain('Database error');
    });

    it('should not silently treat a 500 on the existence-check GET as "does not exist"', async () => {
      // Regression guard: a transient gateway error during the
      // `checkExistingCharacter` GET used to silently look like
      // `{ exists: false }`, which would then proceed to POST a create
      // and surface the resulting 409 unique-constraint error. The
      // current implementation throws on non-404 status so the user
      // gets a clearer "unexpected error" message instead of a
      // misleading creation-collision diagnostic.
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      stub.getPersonality.mockResolvedValueOnce({
        ok: false,
        error: 'Gateway timeout',
        status: 500,
      });

      await handleImport(context, mockConfig);

      // No create or update should fire when the existence check failed
      // ambiguously — we don't know whether the character exists.
      expect(stub.createPersonality).not.toHaveBeenCalled();
      expect(stub.updatePersonality).not.toHaveBeenCalled();
      const editReplyArg = (context.editReply as Mock).mock.calls[0][0];
      // The thrown existence-check error carries the wrapper format, so the
      // classifier surfaces the gateway's own message — better than a generic.
      expect(editReplyArg).toContain('Gateway timeout');
    });
  });

  describe('replace confirmation', () => {
    /** Every reply that carried confirm buttons (the confirmation posts). */
    type ConfirmationPost = {
      embeds: { toJSON(): { description?: string } }[];
      components: unknown[];
    };

    function confirmationPosts(context: Parameters<typeof handleImport>[0]): ConfirmationPost[] {
      const posts: ConfirmationPost[] = [];
      for (const call of (context.editReply as Mock).mock.calls) {
        const payload = call[0] as Partial<ConfirmationPost> | string;
        if (typeof payload === 'object' && Array.isArray(payload.components)) {
          if (payload.components.length > 0) {
            posts.push(payload as ConfirmationPost);
          }
        }
      }
      return posts;
    }

    function arrangeExistingImport(): ReturnType<typeof createMockContext> {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockUpdateScenario(true, { ok: true, data: { id: 'existing-id' } });
      return context;
    }

    it('names the stored display name in the replace confirmation, not the file name', async () => {
      const context = arrangeExistingImport();
      answerConfirmationWith(context, makeClick('cancel'));

      await handleImport(context, mockConfig);

      const [posted] = confirmationPosts(context);
      const description = posted.embeds[0].toJSON().description ?? '';
      expect(description).toContain('Stored Display');
      expect(description).not.toContain('Test Character');
    });

    it('saves nothing before the click and saves once on confirm', async () => {
      const context = arrangeExistingImport();
      // Saves already made when the confirmation is posted; -1 means it never posted.
      let savesAtPost = -1;
      answerConfirmationWith(context, makeClick('confirm'), () => {
        savesAtPost = stub.updatePersonality.mock.calls.length;
      });

      await handleImport(context, mockConfig);

      expect(savesAtPost).toBe(0);
      expect(stub.updatePersonality).toHaveBeenCalledTimes(1);
    });

    it('cancel saves nothing and shows the cancelled text', async () => {
      const context = arrangeExistingImport();
      const click = makeClick('cancel');
      answerConfirmationWith(context, click);

      await handleImport(context, mockConfig);

      expect(stub.updatePersonality).not.toHaveBeenCalled();
      expect(click.update).toHaveBeenCalledWith({
        content: 'ℹ️ Import cancelled. Nothing was changed.',
        embeds: [],
        components: [],
      });
    });

    it('timeout saves nothing and shows the timed-out text', async () => {
      const context = arrangeExistingImport();
      vi.useFakeTimers();
      try {
        const run = handleImport(context, mockConfig);
        await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
        await vi.advanceTimersByTimeAsync(60_000);
        await run;
      } finally {
        vi.useRealTimers();
      }

      expect(stub.updatePersonality).not.toHaveBeenCalled();
      expect(lastReply(context)).toEqual({
        content: 'ℹ️ Import cancelled - confirmation timed out. Nothing was changed.',
        embeds: [],
        components: [],
      });
    });

    it('cancel acknowledgement throwing still shows the cancelled text', async () => {
      const context = arrangeExistingImport();
      answerConfirmationWith(context, makeClick('cancel', true));

      await handleImport(context, mockConfig);

      expect(stub.updatePersonality).not.toHaveBeenCalled();
      expect(lastReply(context)).toEqual({
        content: 'ℹ️ Import cancelled. Nothing was changed.',
        embeds: [],
        components: [],
      });
    });

    it('confirm acknowledgement throwing saves nothing and clears the confirmation', async () => {
      const context = arrangeExistingImport();
      answerConfirmationWith(context, makeClick('confirm', true));

      await handleImport(context, mockConfig);

      expect(stub.updatePersonality).not.toHaveBeenCalled();
      const reply = lastReply(context) as {
        content: unknown;
        embeds: unknown;
        components: unknown;
      };
      expect(reply.embeds).toEqual([]);
      expect(reply.components).toEqual([]);
      expect(reply.content).toBe(
        renderSpec(
          classifyGatewayFailure(new Error('ack failed'), 'character', {
            failedAction: 'import the character',
          })
        )
      );
    });

    it('a new character shows no confirmation', async () => {
      const context = createMockContext();
      mockFetch.mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(JSON.stringify(createValidCharacterData())),
      });
      mockCreateScenario({ ok: true, data: { id: 'new-id' } });

      await handleImport(context, mockConfig);

      expect(confirmationPosts(context)).toEqual([]);
      expect(stub.createPersonality).toHaveBeenCalledTimes(1);
    });
  });
});
