/**
 * Tests for the feedback owner-channel posts cleanup CLI.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

const mockRequireProdConfirmation = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../utils/env-runner.js', async () => {
  const actual =
    await vi.importActual<typeof import('../utils/env-runner.js')>('../utils/env-runner.js');
  return {
    ...actual,
    requireProductionConfirmation: mockRequireProdConfirmation,
  };
});

import {
  classifyFeedbackPosts,
  extractFeedbackIdFromEmbeds,
  runFeedbackPostsCleanup,
} from './cleanup-posts.js';
import type { DiscordChannelMessage } from './discord-rest.js';

const UUID_1 = '550e8400-e29b-41d4-a716-446655440001';
const UUID_2 = '550e8400-e29b-41d4-a716-446655440002';
const UUID_3 = '550e8400-e29b-41d4-a716-446655440003';
const UUID_ORPHAN_1 = '550e8400-e29b-41d4-a716-446655440091';
const UUID_ORPHAN_2 = '550e8400-e29b-41d4-a716-446655440092';

describe('extractFeedbackIdFromEmbeds', () => {
  it('extracts lowercase UUID from a feedback:<uuid> footer', () => {
    expect(
      extractFeedbackIdFromEmbeds([{ footer: { text: `feedback:${UUID_1.toUpperCase()}` } }])
    ).toBe(UUID_1);
  });

  it('returns null when footer is missing or does not match feedback:<uuid>', () => {
    expect(extractFeedbackIdFromEmbeds(undefined)).toBeNull();
    expect(extractFeedbackIdFromEmbeds([])).toBeNull();
    expect(extractFeedbackIdFromEmbeds([{ footer: { text: 'feedback:not-a-uuid' } }])).toBeNull();
    expect(extractFeedbackIdFromEmbeds([{ footer: { text: 'other:prefix' } }])).toBeNull();
  });
});

describe('classifyFeedbackPosts', () => {
  it('classifies toBackfill, alreadyLinked, orphansToDelete, and duplicateLivePosts (newest snowflake wins)', () => {
    const classification = classifyFeedbackPosts(
      [
        { feedbackId: UUID_1, messageId: '830000000000000010', timestamp: '2026-12-01T00:00:00Z' },
        { feedbackId: UUID_1, messageId: '830000000000000020', timestamp: '2026-12-02T00:00:00Z' },
        { feedbackId: UUID_2, messageId: '830000000000000030', timestamp: '2026-12-03T00:00:00Z' },
        {
          feedbackId: UUID_ORPHAN_1,
          messageId: '830000000000000040',
          timestamp: '2026-12-04T00:00:00Z',
        },
      ],
      [
        { id: UUID_1, ownerChannelMessageId: null },
        { id: UUID_2, ownerChannelMessageId: '830000000000000030' },
      ]
    );

    expect(classification.toBackfill).toEqual([
      { feedbackId: UUID_1, messageId: '830000000000000020', timestamp: '2026-12-02T00:00:00Z' },
    ]);
    expect(classification.duplicateLivePosts).toEqual([
      { feedbackId: UUID_1, messageId: '830000000000000010', timestamp: '2026-12-01T00:00:00Z' },
    ]);
    expect(classification.alreadyLinked).toEqual([
      { feedbackId: UUID_2, messageId: '830000000000000030', timestamp: '2026-12-03T00:00:00Z' },
    ]);
    expect(classification.orphansToDelete).toEqual([
      {
        feedbackId: UUID_ORPHAN_1,
        messageId: '830000000000000040',
        timestamp: '2026-12-04T00:00:00Z',
      },
    ]);
  });
});

describe('runFeedbackPostsCleanup', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  function sampleMessages(): DiscordChannelMessage[] {
    return [
      {
        id: '830000000000000001',
        timestamp: '2026-12-01T00:00:00Z',
        embeds: [{ title: '📬 New Feedback', footer: { text: `feedback:${UUID_1}` } }],
      },
      {
        id: '830000000000000002',
        timestamp: '2026-12-02T00:00:00Z',
        embeds: [{ title: '📬 New Feedback', footer: { text: `feedback:${UUID_ORPHAN_1}` } }],
      },
      {
        id: '830000000000000003',
        timestamp: '2026-12-03T00:00:00Z',
        embeds: [{ title: '📬 New Feedback', footer: { text: `feedback:${UUID_ORPHAN_2}` } }],
      },
      {
        id: '830000000000000004',
        timestamp: '2026-12-04T00:00:00Z',
        embeds: [{ title: '📬 New Feedback', footer: { text: 'legacy-footer' } }],
      },
      {
        id: '830000000000000005',
        timestamp: '2026-12-05T00:00:00Z',
        embeds: [{ title: '📬 New Feedback', footer: { text: `feedback:${UUID_3}` } }],
      },
    ];
  }

  it('dry-run performs zero DB writes and zero DELETE requests and reports unmatched legacy embeds', async () => {
    const findMany = vi.fn().mockResolvedValue([
      { id: UUID_1, ownerChannelMessageId: null },
      { id: UUID_3, ownerChannelMessageId: '830000000000000005' },
    ]);
    const updateMany = vi.fn();
    const prisma = { userFeedback: { findMany, updateMany } } as unknown as PrismaClient;
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(sampleMessages()), { status: 200 }));

    const result = await runFeedbackPostsCleanup(
      { env: 'dev', apply: false },
      {
        prisma,
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        sleep: vi.fn().mockResolvedValue(undefined),
        credentials: { discordToken: 'fake-token', channelId: '900000000000000099' },
      }
    );

    expect(result).toEqual({
      dryRun: true,
      messagesScanned: 5,
      feedbackEmbedsMatched: 4,
      unmatchedFeedbackTitledEmbeds: 1,
      toBackfill: 1,
      alreadyLinked: 1,
      duplicateLivePosts: 0,
      orphansToDelete: 2,
      backfilled: 0,
      deleted: 0,
      alreadyGone: 0,
      deleteFailed: 0,
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockRequireProdConfirmation).not.toHaveBeenCalled();
  });

  it('apply backfills live null rows, deletes orphans, logs failures without aborting, and gates prod confirmation', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: UUID_1, ownerChannelMessageId: null }]);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { userFeedback: { findMany, updateMany } } as unknown as PrismaClient;
    const sleep = vi.fn().mockResolvedValue(undefined);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              id: '830000000000000001',
              timestamp: '2026-12-01T00:00:00Z',
              embeds: [{ footer: { text: `feedback:${UUID_1}` } }],
            },
            {
              id: '830000000000000002',
              timestamp: '2026-12-02T00:00:00Z',
              embeds: [{ footer: { text: `feedback:${UUID_ORPHAN_1}` } }],
            },
            {
              id: '830000000000000003',
              timestamp: '2026-12-03T00:00:00Z',
              embeds: [{ footer: { text: `feedback:${UUID_ORPHAN_2}` } }],
            },
          ]),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response('boom', { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));

    const result = await runFeedbackPostsCleanup(
      { env: 'prod', apply: true, force: false },
      {
        prisma,
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        sleep,
        credentials: { discordToken: 'fake-token', channelId: '900000000000000099' },
      }
    );

    expect(mockRequireProdConfirmation).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: UUID_1, ownerChannelMessageId: null },
      data: { ownerChannelMessageId: '830000000000000001' },
    });
    expect(sleep).toHaveBeenCalledWith(500);
    expect(result).toEqual({
      dryRun: false,
      messagesScanned: 3,
      feedbackEmbedsMatched: 3,
      unmatchedFeedbackTitledEmbeds: 0,
      toBackfill: 1,
      alreadyLinked: 0,
      duplicateLivePosts: 0,
      orphansToDelete: 2,
      backfilled: 1,
      deleted: 0,
      alreadyGone: 1,
      deleteFailed: 1,
    });
    expect(consoleWarnSpy).toHaveBeenCalledTimes(1);
  });
});
