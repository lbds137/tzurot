/**
 * Tests for MessageReferenceExtractor (Orchestration Facade)
 *
 * This facade coordinates ReferenceCrawler and ReferenceFormatter.
 * Component-specific tests are in their respective test files:
 * - ReferenceCrawler.test.ts - BFS traversal, deduplication
 * - ReferenceFormatter.test.ts - Sorting, numbering, link replacement
 * - ReplyReferenceStrategy.test.ts - Reply extraction logic
 * - LinkReferenceStrategy.test.ts - Link parsing logic
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageReferenceExtractor } from './MessageReferenceExtractor.js';
import {
  createMockMessage,
  createMockTextChannel,
  createMockUser,
  createMockGuild,
  createMockCollection,
} from '../test/mocks/Discord.mock.js';
import type { Client } from 'discord.js';

// Mock Redis
vi.mock('../redis.js', () => ({
  voiceTranscriptCache: {
    store: vi.fn(),
    get: vi.fn(),
  },
}));

// Mock the logger
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: vi.fn(() => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    })),
  };
});

describe('MessageReferenceExtractor (Orchestration)', () => {
  let extractor: MessageReferenceExtractor;

  beforeEach(() => {
    vi.clearAllMocks();

    // Use 0ms delay for faster tests
    extractor = new MessageReferenceExtractor({
      maxReferences: 10,
      embedProcessingDelayMs: 0,
    });
  });

  function createConfiguredChannel(overrides: any = {}) {
    return createMockTextChannel({
      isDMBased: vi.fn(() => false),
      isTextBased: vi.fn(() => true),
      ...overrides,
    });
  }

  describe('Orchestration', () => {
    it('should return empty array for message with no references', async () => {
      const mockChannel = createConfiguredChannel({
        messages: {
          fetch: vi.fn().mockResolvedValue(createMockMessage()),
        },
      });

      const message = createMockMessage({
        content: 'Hello world',
        reference: null,
        channel: mockChannel,
      });

      const { rawReferences: references } =
        await extractor.extractReferencesWithReplacement(message);

      expect(references).toEqual([]);
    });

    it('returns the refetched message alongside rawReferences and updatedContent', async () => {
      const refetchedMessage = createMockMessage({
        id: 'msg-refetched',
        content: 'https://x.com/user/status/1',
      });
      const mockChannel = createConfiguredChannel({
        messages: {
          fetch: vi.fn().mockResolvedValue(refetchedMessage),
        },
      });
      const originalMessage = createMockMessage({
        id: 'msg-refetched',
        content: 'https://x.com/user/status/1',
        reference: null,
        channel: mockChannel,
      });

      const result = await extractor.extractReferencesWithReplacement(originalMessage);

      expect(result.refreshedMessage).toBe(refetchedMessage);
    });

    it('fetches the trigger message with force: true so Discord is reached instead of the local cache', async () => {
      const refetchedMessage = createMockMessage({
        id: 'msg-force-refetch',
        content: 'https://x.com/user/status/1',
      });
      const mockChannel = createConfiguredChannel({
        messages: {
          fetch: vi.fn().mockResolvedValue(refetchedMessage),
        },
      });
      const originalMessage = createMockMessage({
        id: 'msg-force-refetch',
        content: 'https://x.com/user/status/1',
        reference: null,
        channel: mockChannel,
      });

      await extractor.extractReferencesWithReplacement(originalMessage);

      expect(mockChannel.messages.fetch).toHaveBeenCalledWith({
        message: 'msg-force-refetch',
        force: true,
      });
    });

    it('should extract and format reply references', async () => {
      const referencedMessage = createMockMessage({
        id: 'referenced-123',
        content: 'Original message',
        author: createMockUser({ username: 'OriginalUser' }),
        createdAt: new Date('2025-11-02T12:00:00Z'),
        channel: createConfiguredChannel(),
      });

      const mockChannel = createConfiguredChannel({}) as any;

      const message = createMockMessage({
        id: 'msg-123',
        content: 'Reply message',
        channel: mockChannel,
        reference: { messageId: 'referenced-123' } as any,
        fetchReference: vi.fn().mockResolvedValue(referencedMessage),
      });

      mockChannel.messages = {
        fetch: vi.fn().mockResolvedValue(message),
      };

      const { rawReferences: references } =
        await extractor.extractReferencesWithReplacement(message);

      expect(references).toHaveLength(1);
      expect(references[0].referenceNumber).toBe(1);
      expect(references[0].authorUsername).toBe('OriginalUser');
      expect(references[0].content).toBe('Original message');
    });

    it('stamps authorPersonalityId on a reference our own webhook authored', async () => {
      // The WIRING test for the resolver: its own unit tests prove the lookup
      // logic, and neither they nor any other test in this file can see that
      // `extractReferencesWithReplacement` actually calls it. Resolution fails
      // soft by design, so a dropped call looks exactly like a cache miss —
      // every suite here stays green with the whole step deleted.
      const PERSONALITY = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const fromWebhookCache = vi.fn().mockResolvedValue(PERSONALITY);
      const wired = new MessageReferenceExtractor({
        maxReferences: 10,
        embedProcessingDelayMs: 0,
        authorPersonalityLookups: { fromWebhookCache },
      });

      const referencedMessage = createMockMessage({
        id: 'referenced-123',
        content: 'a sibling character line',
        author: createMockUser({ username: 'Ha-Shem', bot: true }),
        createdAt: new Date('2025-11-02T12:00:00Z'),
        channel: createConfiguredChannel(),
        webhookId: 'webhook-1',
        // `classifyReferenceAuthorRole` reads BOTH off the REFERENCED message:
        // applicationId === client.user.id is what makes it our own webhook.
        applicationId: 'client-1',
        client: { user: { id: 'client-1' } } as any as Client,
      });

      const mockChannel = createConfiguredChannel({}) as any;
      const message = createMockMessage({
        id: 'msg-123',
        content: 'Reply message',
        channel: mockChannel,
        reference: { messageId: 'referenced-123' } as any,
        fetchReference: vi.fn().mockResolvedValue(referencedMessage),
        client: { user: { id: 'client-1' } } as any as Client,
      });
      mockChannel.messages = { fetch: vi.fn().mockResolvedValue(message) };

      const { rawReferences: references } = await wired.extractReferencesWithReplacement(message);

      expect(fromWebhookCache).toHaveBeenCalledWith('referenced-123');
      expect(references[0].authorRole).toBe('assistant');
      expect(references[0].authorPersonalityId).toBe(PERSONALITY);
    });

    describe('denylist context filter', () => {
      const makeReply = (isBlockDenied: ((id: string) => boolean) | undefined) => {
        // grandparent (nested, depth 1) <- parent (depth 0) <- trigger message
        const grandparent = createMockMessage({
          id: 'grandparent-1',
          content: 'nested secret text',
          author: createMockUser({ id: 'user-nested', username: 'NestedUser' }),
          createdAt: new Date('2025-11-02T11:00:00Z'),
          channel: createConfiguredChannel(),
        });
        const parent = createMockMessage({
          id: 'parent-1',
          content: 'parent secret text',
          author: createMockUser({ id: 'user-parent', username: 'ParentUser' }),
          createdAt: new Date('2025-11-02T12:00:00Z'),
          channel: createConfiguredChannel(),
          reference: { messageId: 'grandparent-1' } as any,
          fetchReference: vi.fn().mockResolvedValue(grandparent),
        });
        const mockChannel = createConfiguredChannel({}) as any;
        const message = createMockMessage({
          id: 'msg-trigger',
          content: 'Reply message',
          channel: mockChannel,
          reference: { messageId: 'parent-1' } as any,
          fetchReference: vi.fn().mockResolvedValue(parent),
        });
        mockChannel.messages = { fetch: vi.fn().mockResolvedValue(message) };
        const wired = new MessageReferenceExtractor({
          maxReferences: 10,
          embedProcessingDelayMs: 0,
          isBlockDenied,
        });
        return { wired, message };
      };

      it('hides a blocked reply author and a blocked nested author, keeping others', async () => {
        const isBlockDenied = vi.fn((id: string) => id === 'user-parent' || id === 'user-nested');
        const { wired, message } = makeReply(isBlockDenied);

        const { rawReferences, updatedContent } =
          await wired.extractReferencesWithReplacement(message);

        expect(rawReferences).toHaveLength(2);
        for (const ref of rawReferences) {
          expect(ref.content).toBe('message hidden');
          expect(ref.authorUsername).toBe('hidden');
          expect(ref.embeds).toBe('');
          expect(ref).not.toHaveProperty('attachments');
        }
        expect(rawReferences.map(r => r.discordMessageId).sort()).toEqual([
          'grandparent-1',
          'parent-1',
        ]);
        expect(JSON.stringify(rawReferences)).not.toContain('secret');
        expect(updatedContent).not.toContain('secret');
        expect(isBlockDenied).toHaveBeenCalledWith('user-parent');
        expect(isBlockDenied).toHaveBeenCalledWith('user-nested');
      });

      it('hides only the blocked author when another author is not blocked', async () => {
        const { wired, message } = makeReply(id => id === 'user-nested');

        const { rawReferences } = await wired.extractReferencesWithReplacement(message);

        const byId = Object.fromEntries(rawReferences.map(r => [r.discordMessageId, r]));
        expect(byId['grandparent-1'].content).toBe('message hidden');
        expect(byId['parent-1'].content).toBe('parent secret text');
        expect(byId['parent-1'].authorUsername).toBe('ParentUser');
      });

      it('hides a message-LINK reference to a blocked author on the trigger path', async () => {
        const linkedMessage = createMockMessage({
          id: 'linked-456',
          content: 'linked secret text',
          author: createMockUser({ id: 'user-linked', username: 'LinkedUser' }),
          channel: createConfiguredChannel(),
        });
        const guild = createMockGuild({ id: '123' });
        const linkTargetChannel = createConfiguredChannel({
          id: '456',
          messages: { fetch: vi.fn().mockResolvedValue(linkedMessage) },
        });
        guild.channels = {
          cache: createMockCollection([[linkTargetChannel.id, linkTargetChannel]]),
        } as any;
        const client = {
          guilds: { cache: createMockCollection([[guild.id, guild]]) },
        } as any as Client;
        const message = createMockMessage({
          content: 'Check this https://discord.com/channels/123/456/789',
          reference: null,
          client,
        });
        const mockChannel = createConfiguredChannel({
          messages: { fetch: vi.fn().mockResolvedValue(message) },
        });
        Object.defineProperty(message, 'channel', { value: mockChannel, writable: true });
        const isBlockDenied = vi.fn((id: string) => id === 'user-linked');
        const wired = new MessageReferenceExtractor({
          maxReferences: 10,
          embedProcessingDelayMs: 0,
          isBlockDenied,
        });

        const { rawReferences, updatedContent } =
          await wired.extractReferencesWithReplacement(message);

        expect(isBlockDenied).toHaveBeenCalledWith('user-linked');
        expect(rawReferences).toHaveLength(1);
        expect(rawReferences[0].content).toBe('message hidden');
        expect(rawReferences[0].authorUsername).toBe('hidden');
        expect(JSON.stringify(rawReferences)).not.toContain('secret');
        expect(updatedContent).toContain('[Reference 1]');
        expect(updatedContent).not.toContain('secret');
      });

      it('changes nothing without a predicate', async () => {
        const { wired, message } = makeReply(undefined);

        const { rawReferences } = await wired.extractReferencesWithReplacement(message);

        expect(rawReferences.map(r => r.content).sort()).toEqual([
          'nested secret text',
          'parent secret text',
        ]);
      });
    });

    it('should extract and format link references', async () => {
      const linkedMessage = createMockMessage({
        id: 'linked-456',
        content: 'Linked message content',
        author: createMockUser({ username: 'LinkedUser' }),
        channel: createConfiguredChannel(),
      });

      const guild = createMockGuild({ id: '123' });
      const linkTargetChannel = createConfiguredChannel({
        id: '456',
        messages: {
          fetch: vi.fn().mockResolvedValue(linkedMessage),
        },
      });

      guild.channels = {
        cache: createMockCollection([[linkTargetChannel.id, linkTargetChannel]]),
      } as any;

      const client = {
        guilds: {
          cache: createMockCollection([[guild.id, guild]]),
        },
      } as any as Client;

      const message = createMockMessage({
        content: 'Check this https://discord.com/channels/123/456/789',
        reference: null,
        client,
      });

      const mockChannel = createConfiguredChannel({
        messages: {
          fetch: vi.fn().mockResolvedValue(message),
        },
      });
      Object.defineProperty(message, 'channel', { value: mockChannel, writable: true });

      const { rawReferences: references } =
        await extractor.extractReferencesWithReplacement(message);

      expect(references).toHaveLength(1);
      expect(references[0].referenceNumber).toBe(1);
      expect(references[0].authorUsername).toBe('LinkedUser');
    });

    it('should replace Discord links with [Reference N] placeholders', async () => {
      const linkedMessage = createMockMessage({
        id: 'linked-456',
        content: 'Linked content',
        author: createMockUser({ username: 'User' }),
        channel: createConfiguredChannel(),
      });

      const guild = createMockGuild({ id: '123' });
      const linkTargetChannel = createConfiguredChannel({
        id: '456',
        messages: {
          fetch: vi.fn().mockResolvedValue(linkedMessage),
        },
      });

      guild.channels = {
        cache: createMockCollection([[linkTargetChannel.id, linkTargetChannel]]),
      } as any;

      const client = {
        guilds: {
          cache: createMockCollection([[guild.id, guild]]),
        },
      } as any as Client;

      const message = createMockMessage({
        content: 'See https://discord.com/channels/123/456/789',
        reference: null,
        client,
      });

      const mockChannel = createConfiguredChannel({
        messages: {
          fetch: vi.fn().mockResolvedValue(message),
        },
      });
      Object.defineProperty(message, 'channel', { value: mockChannel, writable: true });

      const result = await extractor.extractReferencesWithReplacement(message);

      expect(result.rawReferences).toHaveLength(1);
      expect(result.updatedContent).toBe('See [Reference 1]');
    });

    it('should respect maxReferences limit', async () => {
      const guild = createMockGuild({ id: '123' });
      const client = {
        guilds: {
          cache: createMockCollection([[guild.id, guild]]),
        },
      } as any as Client;

      // Create content with 15 message links
      const links = Array.from(
        { length: 15 },
        (_, i) => `https://discord.com/channels/123/456/${i}`
      ).join(' ');

      const message = createMockMessage({
        content: links,
        reference: null,
        client,
      });

      const mockChannel = createConfiguredChannel({
        messages: {
          fetch: vi.fn().mockResolvedValue(message),
        },
      });
      Object.defineProperty(message, 'channel', { value: mockChannel, writable: true });

      // Mock each link to resolve to a message
      Array.from({ length: 15 }, (_, i) => {
        const channel = createConfiguredChannel({
          id: '456',
          messages: {
            fetch: vi.fn().mockResolvedValue(
              createMockMessage({
                id: String(i),
                content: `Message ${i}`,
                author: createMockUser({ username: `User${i}` }),
              })
            ),
          },
        });

        guild.channels = {
          cache: createMockCollection([['456', channel]]),
        } as any;
      });

      // Use extractor with limit of 10
      const limitedExtractor = new MessageReferenceExtractor({
        maxReferences: 10,
        embedProcessingDelayMs: 0,
      });

      const { rawReferences: references } =
        await limitedExtractor.extractReferencesWithReplacement(message);

      // Should limit to 10
      expect(references.length).toBeLessThanOrEqual(10);
    });
  });

  describe('Deduplication', () => {
    it('still emits a REPLY reference that is already in history', async () => {
      // A reply whose target is already in the chat log is not dropped — the AI
      // still needs to know WHICH message the user is responding to. It ships
      // as the full snapshot; ai-worker decides whether to stub it.
      const referencedMessage = createMockMessage({
        id: 'referenced-123',
        content: 'Already in history - preserved as stub',
        channel: createConfiguredChannel(),
      });

      const message = createMockMessage({
        id: 'msg-123',
        reference: { messageId: 'referenced-123' } as any,
        fetchReference: vi.fn().mockResolvedValue(referencedMessage),
      });

      const mockChannel = createConfiguredChannel({
        messages: {
          fetch: vi.fn().mockResolvedValue(message),
        },
      });
      Object.defineProperty(message, 'channel', { value: mockChannel, writable: true });

      const dedupExtractor = new MessageReferenceExtractor({
        maxReferences: 10,
        embedProcessingDelayMs: 0,
        conversationHistoryMessageIds: ['referenced-123'], // Mark as already in history
      });

      const { rawReferences: references } =
        await dedupExtractor.extractReferencesWithReplacement(message);

      expect(references.length).toBe(1);
      expect(references[0].isDeduplicated).toBeUndefined();
      expect(references[0].content).toBe('Already in history - preserved as stub');
    });

    it('ships dedup-INVARIANT rawReferences + content (the channel-history read is vestigial for the envelope)', async () => {
      // `conversationHistoryMessageIds` IS bot-client's channel-history read output. It
      // drives the dedup decision, which routes a reference between the formatter's
      // deduped and regular branches. This proves that decision leaves the SHIPPED
      // `rawReferences` and the rewritten content byte-identical either way, because
      // both branches push the same full raw snapshot and increment the same
      // reference number. That
      // invariance is precisely why the worker can re-derive dedup from the raw
      // snapshots against its OWN history and bot-client's channel-history read is
      // vestigial for the thin envelope (the 2.5d history-eviction precondition).
      const sharedReferenced = createMockMessage({
        id: 'referenced-123',
        content: 'Already in history - preserved as stub',
        channel: createConfiguredChannel(),
      });
      // One shared referenced message → its createdAt is identical across both
      // extractions, so the raw snapshot's timestamp is comparable (the mock's
      // default createdAt is `new Date()`, which would otherwise drift per build).
      const buildTrigger = (): ReturnType<typeof createMockMessage> => {
        const message = createMockMessage({
          id: 'msg-123',
          reference: { messageId: 'referenced-123' } as any,
          fetchReference: vi.fn().mockResolvedValue(sharedReferenced),
        });
        const mockChannel = createConfiguredChannel({
          messages: { fetch: vi.fn().mockResolvedValue(message) },
        });
        Object.defineProperty(message, 'channel', { value: mockChannel, writable: true });
        return message;
      };
      const extract = (historyIds: string[]) =>
        new MessageReferenceExtractor({
          maxReferences: 10,
          embedProcessingDelayMs: 0,
          conversationHistoryMessageIds: historyIds,
        }).extractReferencesWithReplacement(buildTrigger());

      const notDeduped = await extract([]); // ref NOT in history → regular branch
      const deduped = await extract(['referenced-123']); // ref in history → deduped branch

      // The dedup decision now leaves no trace ANYWHERE on this side — not just
      // on the wire.
      expect(deduped.rawReferences).toEqual(notDeduped.rawReferences);
      expect(deduped.updatedContent).toEqual(notDeduped.updatedContent);
    });
  });
});
