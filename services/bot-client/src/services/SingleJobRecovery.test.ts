/**
 * SingleJobRecovery Unit Tests
 *
 * Every collaborator is mocked, so the tests assert what crosses each seam:
 * the exact context handed to `jobTracker.trackJob` (recovery's whole output),
 * the ids used for the Discord and personality lookups, and which entries are
 * deleted. A recovery that adopted a structurally-wrong context would satisfy
 * a "resumed = 1" assertion while still dropping the user's reply.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Client } from 'discord.js';
import { ApiErrorCategory, USER_ERROR_MESSAGES } from '@tzurot/common-types/constants/error';
import type { ModeEndedNotice } from '@tzurot/common-types/types/memory-modes';
import { TRACKED_JOB_MAX_LIFETIME_MS, type JobTracker } from './JobTracker.js';
import type { DiscordResponseSender } from './DiscordResponseSender.js';
import {
  EXPIRED_NOTICE_MAX_AGE_MS,
  type PersistedJobContext,
  type SingleJobPersistence,
} from './SingleJobPersistence.js';
import { MAX_EXPIRED_DISCARD_NOTICES, SingleJobRecovery } from './SingleJobRecovery.js';
import type { IPersonalityLoader } from '../types/IPersonalityLoader.js';
import { fetchTypingChannel } from '../utils/fetchTypingChannel.js';

vi.mock('../utils/fetchTypingChannel.js', () => ({
  fetchTypingChannel: vi.fn(),
}));

const mockFetchTypingChannel = vi.mocked(fetchTypingChannel);

const PERSONALITY = { id: 'pers-uuid', slug: 'lila', name: 'Lila' };

function messageEntry(overrides: Partial<PersistedJobContext> = {}): PersistedJobContext {
  return {
    jobId: 'job-msg',
    kind: 'message',
    channelId: 'channel-1',
    guildId: 'guild-1',
    clientId: 'bot-1',
    userMessageTime: '2026-08-29T16:40:03.694Z',
    personalityId: 'pers-uuid',
    personalitySlug: 'lila',
    personaId: 'persona-1',
    userId: 'user-1',
    startTime: Date.now() - 60_000,
    sourceMessageId: 'msg-1',
    userMessageContent: 'hello there',
    isAutoResponse: false,
    ...overrides,
  } as PersistedJobContext;
}

function slashEntry(overrides: Partial<PersistedJobContext> = {}): PersistedJobContext {
  return {
    jobId: 'job-slash',
    kind: 'slash',
    channelId: 'channel-2',
    guildId: null,
    clientId: 'bot-1',
    userMessageTime: '2026-08-29T16:40:03.694Z',
    personalityId: 'pers-uuid',
    personalitySlug: 'lila',
    personaId: 'persona-2',
    userId: 'user-2',
    startTime: Date.now() - 60_000,
    characterSlug: 'lila',
    isWeighInMode: false,
    ...overrides,
  } as PersistedJobContext;
}

describe('SingleJobRecovery', () => {
  let persistence: { scanAll: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
  let jobTracker: { trackJob: ReturnType<typeof vi.fn> };
  let personalityService: { loadPersonality: ReturnType<typeof vi.fn> };
  let responseSender: { sendResponse: ReturnType<typeof vi.fn> };
  let channel: {
    id: string;
    send: ReturnType<typeof vi.fn>;
    messages: { fetch: ReturnType<typeof vi.fn> };
  };
  let recovery: SingleJobRecovery;

  beforeEach(() => {
    vi.clearAllMocks();
    persistence = {
      scanAll: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    jobTracker = { trackJob: vi.fn() };
    personalityService = { loadPersonality: vi.fn().mockResolvedValue(PERSONALITY) };
    responseSender = {
      sendResponse: vi.fn().mockResolvedValue({ chunkMessageIds: ['m1'], chunkCount: 1 }),
    };
    channel = {
      id: 'channel-1',
      send: vi.fn().mockResolvedValue({ id: 'fallback-1' }),
      messages: { fetch: vi.fn().mockResolvedValue({ id: 'msg-1' }) },
    };
    mockFetchTypingChannel.mockResolvedValue(channel as never);

    recovery = new SingleJobRecovery({
      persistence: persistence as unknown as SingleJobPersistence,
      jobTracker: jobTracker as unknown as JobTracker,
      personalityService: personalityService as unknown as IPersonalityLoader,
      discordClient: {} as Client,
      responseSender: responseSender as unknown as Pick<DiscordResponseSender, 'sendResponse'>,
    });
  });

  describe('run', () => {
    it('returns zeroed stats and touches nothing when there is nothing to recover', async () => {
      const stats = await recovery.run();

      expect(stats).toEqual({
        entriesScanned: 0,
        entriesResumed: 0,
        entriesDiscarded: 0,
        entriesExpired: 0,
        discardNoticesSent: 0,
      });
      expect(jobTracker.trackJob).not.toHaveBeenCalled();
    });

    it('degrades to a no-op when the scan itself throws — startup must not fail', async () => {
      persistence.scanAll.mockRejectedValue(new Error('Redis down'));

      await expect(recovery.run()).resolves.toMatchObject({ entriesScanned: 0 });
    });

    it('re-adopts a message job with the rebuilt context and its ORIGINAL startTime', async () => {
      const entry = messageEntry();
      persistence.scanAll.mockResolvedValue([entry]);

      const stats = await recovery.run();

      expect(stats.entriesResumed).toBe(1);
      expect(jobTracker.trackJob).toHaveBeenCalledWith(
        'job-msg',
        {
          kind: 'message',
          channel,
          guildId: 'guild-1',
          clientId: 'bot-1',
          userMessageTime: new Date('2026-08-29T16:40:03.694Z'),
          personality: PERSONALITY,
          personaId: 'persona-1',
          message: { id: 'msg-1' },
          userMessageContent: 'hello there',
          isAutoResponse: false,
        },
        { startTime: entry.startTime }
      );
    });

    it('restores each recovered job’s own turn mode, message and slash', async () => {
      const sessionMode = { usesPast: true, leavesTrace: false, knowsYou: true };
      const freshMode = { usesPast: false, leavesTrace: true, knowsYou: true };
      persistence.scanAll.mockResolvedValue([
        messageEntry({ turnMode: sessionMode }),
        slashEntry({ turnMode: freshMode }),
      ]);

      await recovery.run();

      expect(jobTracker.trackJob).toHaveBeenCalledWith(
        'job-msg',
        expect.objectContaining({ turnMode: sessionMode }),
        expect.anything()
      );
      expect(jobTracker.trackJob).toHaveBeenCalledWith(
        'job-slash',
        expect.objectContaining({ turnMode: freshMode }),
        expect.anything()
      );
    });

    it('restores endedMode on recovered message and slash jobs', async () => {
      const endedMode: ModeEndedNotice = {
        endedMode: 'fresh',
        remainingMode: 'normal',
        scope: 'all',
        endedAt: '2026-12-27T12:30:00.000Z',
        ackMarkers: [{ target: 'all', switchName: 'fresh', endsAt: '2026-12-27T12:30:00.000Z' }],
      };
      persistence.scanAll.mockResolvedValue([
        messageEntry({ endedMode }),
        slashEntry({ endedMode }),
      ]);

      await recovery.run();

      expect(jobTracker.trackJob).toHaveBeenCalledWith(
        'job-msg',
        expect.objectContaining({ endedMode }),
        expect.anything()
      );
      expect(jobTracker.trackJob).toHaveBeenCalledWith(
        'job-slash',
        expect.objectContaining({ endedMode }),
        expect.anything()
      );
    });

    it('restores skippedTriggerMessageIds on recovered message jobs and triggerMessageIds on recovered slash jobs', async () => {
      const msgWithSkips = messageEntry({
        jobId: 'job-msg-skips',
        skippedTriggerMessageIds: ['111111111111111111', '222222222222222222'],
      });
      const slashWithTriggers = slashEntry({
        jobId: 'job-slash-triggers',
        triggerMessageIds: ['333333333333333333'],
      });
      persistence.scanAll.mockResolvedValue([msgWithSkips, slashWithTriggers]);

      const stats = await recovery.run();

      expect(stats.entriesResumed).toBe(2);
      expect(jobTracker.trackJob).toHaveBeenCalledWith(
        'job-msg-skips',
        expect.objectContaining({
          kind: 'message',
          skippedTriggerMessageIds: ['111111111111111111', '222222222222222222'],
        }),
        { startTime: msgWithSkips.startTime }
      );
      expect(jobTracker.trackJob).toHaveBeenCalledWith(
        'job-slash-triggers',
        expect.objectContaining({
          kind: 'slash',
          triggerMessageIds: ['333333333333333333'],
        }),
        { startTime: slashWithTriggers.startTime }
      );
    });

    it('re-adopts a slash job without attempting a source-message fetch', async () => {
      persistence.scanAll.mockResolvedValue([slashEntry()]);

      const stats = await recovery.run();

      expect(stats.entriesResumed).toBe(1);
      expect(channel.messages.fetch).not.toHaveBeenCalled();
      expect(jobTracker.trackJob).toHaveBeenCalledWith(
        'job-slash',
        expect.objectContaining({
          kind: 'slash',
          characterSlug: 'lila',
          isWeighInMode: false,
          userId: 'user-2',
          guildId: null,
        }),
        expect.anything()
      );
    });

    it('re-adopting restores the typing indicator by going through the normal tracking path', async () => {
      // TASK-820: a rehydrated job showed no typing indicator. Adoption via
      // `trackJob` (rather than a direct map write) is what makes the
      // indicator resume, so the seam assertion IS the acceptance check.
      persistence.scanAll.mockResolvedValue([messageEntry()]);

      await recovery.run();

      expect(jobTracker.trackJob).toHaveBeenCalledTimes(1);
    });

    it('looks the personality up by id first, falling back to slug on a rename', async () => {
      personalityService.loadPersonality
        .mockResolvedValueOnce(null) // id lookup misses
        .mockResolvedValueOnce(PERSONALITY); // slug lookup hits
      persistence.scanAll.mockResolvedValue([messageEntry()]);

      const stats = await recovery.run();

      expect(personalityService.loadPersonality).toHaveBeenNthCalledWith(1, 'pers-uuid', 'user-1');
      expect(personalityService.loadPersonality).toHaveBeenNthCalledWith(2, 'lila', 'user-1');
      expect(stats.entriesResumed).toBe(1);
    });

    it('discards and deletes an entry whose channel is gone without posting a notice', async () => {
      mockFetchTypingChannel.mockResolvedValue(null);
      persistence.scanAll.mockResolvedValue([messageEntry()]);

      const stats = await recovery.run();

      expect(stats).toMatchObject({
        entriesResumed: 0,
        entriesDiscarded: 1,
        discardNoticesSent: 0,
      });
      expect(persistence.delete).toHaveBeenCalledWith('job-msg');
      expect(jobTracker.trackJob).not.toHaveBeenCalled();
      expect(responseSender.sendResponse).not.toHaveBeenCalled();
    });

    it('discards an entry whose source message was deleted and posts the timeout notice', async () => {
      const customPersonality = { ...PERSONALITY, errorMessage: 'Lila lost the thread.' };
      personalityService.loadPersonality.mockResolvedValue(customPersonality);
      channel.messages.fetch.mockRejectedValue(new Error('Unknown Message'));
      persistence.scanAll.mockResolvedValue([
        messageEntry({ jobId: 'llm-job-msg', isAutoResponse: true }),
      ]);

      const stats = await recovery.run();

      expect(stats).toMatchObject({
        entriesResumed: 0,
        entriesDiscarded: 1,
        discardNoticesSent: 1,
      });
      expect(persistence.delete).toHaveBeenCalledWith('llm-job-msg');
      expect(responseSender.sendResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          content: 'Lila lost the thread.',
          personality: customPersonality,
          channel,
          guildId: 'guild-1',
          clientId: 'bot-1',
          isAutoResponse: true,
          failure: { category: ApiErrorCategory.TIMEOUT, referenceId: 'job-msg' },
        })
      );
    });

    it('discards an entry whose personality is no longer accessible and posts the timeout notice with a sentinel', async () => {
      personalityService.loadPersonality.mockResolvedValue(null);
      persistence.scanAll.mockResolvedValue([messageEntry({ jobId: 'llm-job-pers' })]);

      const stats = await recovery.run();

      expect(stats).toMatchObject({
        entriesResumed: 0,
        entriesDiscarded: 1,
        discardNoticesSent: 1,
      });
      expect(persistence.delete).toHaveBeenCalledWith('llm-job-pers');
      expect(responseSender.sendResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          content: USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT],
          personality: expect.objectContaining({
            id: 'pers-uuid',
            slug: 'lila',
            name: 'lila',
            displayName: 'lila',
          }),
          channel,
          guildId: 'guild-1',
          clientId: 'bot-1',
          failure: { category: ApiErrorCategory.TIMEOUT, referenceId: 'job-pers' },
        })
      );
    });

    it('treats a throwing personality load as inaccessible, discarding with a notice', async () => {
      personalityService.loadPersonality.mockRejectedValue(new Error('gateway 500'));
      persistence.scanAll.mockResolvedValue([messageEntry()]);

      await expect(recovery.run()).resolves.toMatchObject({
        entriesDiscarded: 1,
        discardNoticesSent: 1,
      });
      expect(responseSender.sendResponse).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['message', messageEntry],
      ['slash', slashEntry],
    ] as const)(
      'expires a %s entry between slot lifetime and cutoff and posts the timeout notice',
      async (_kind, makeEntry) => {
        const entry = makeEntry({ startTime: Date.now() - TRACKED_JOB_MAX_LIFETIME_MS - 1000 });
        persistence.scanAll.mockResolvedValue([entry]);

        const stats = await recovery.run();

        expect(stats).toMatchObject({
          entriesExpired: 1,
          entriesDiscarded: 1,
          entriesResumed: 0,
          discardNoticesSent: 1,
        });
        expect(jobTracker.trackJob).not.toHaveBeenCalled();
        expect(mockFetchTypingChannel).toHaveBeenCalledWith({}, entry.channelId);
        expect(responseSender.sendResponse).toHaveBeenCalledWith(
          expect.objectContaining({
            content: USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT],
            personality: PERSONALITY,
            channel,
            guildId: entry.guildId,
            clientId: entry.clientId,
          })
        );
      }
    );

    it('falls back to a sentinel personality when posting the notice for an expired entry', async () => {
      personalityService.loadPersonality.mockResolvedValue(null);
      persistence.scanAll.mockResolvedValue([
        messageEntry({ startTime: Date.now() - TRACKED_JOB_MAX_LIFETIME_MS - 1000 }),
      ]);

      const stats = await recovery.run();

      expect(stats).toMatchObject({
        entriesExpired: 1,
        entriesDiscarded: 1,
        discardNoticesSent: 1,
      });
      expect(responseSender.sendResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          content: USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT],
          personality: expect.objectContaining({ id: 'pers-uuid', slug: 'lila' }),
        })
      );
    });

    it('silently discards an expired entry whose channel is unavailable while counting it against the fetch cap', async () => {
      mockFetchTypingChannel.mockResolvedValue(null);
      persistence.scanAll.mockResolvedValue([
        messageEntry({ startTime: Date.now() - TRACKED_JOB_MAX_LIFETIME_MS - 1000 }),
      ]);

      const stats = await recovery.run();

      expect(stats).toMatchObject({
        entriesExpired: 1,
        entriesDiscarded: 1,
        discardNoticesSent: 0,
      });
      expect(mockFetchTypingChannel).toHaveBeenCalledTimes(1);
      expect(responseSender.sendResponse).not.toHaveBeenCalled();
    });

    it('discards silently with no Discord fetch when older than EXPIRED_NOTICE_MAX_AGE_MS', async () => {
      persistence.scanAll.mockResolvedValue([
        messageEntry({ startTime: Date.now() - EXPIRED_NOTICE_MAX_AGE_MS - 1 }),
      ]);

      const stats = await recovery.run();

      expect(stats).toMatchObject({
        entriesExpired: 1,
        entriesDiscarded: 1,
        entriesResumed: 0,
        discardNoticesSent: 0,
      });
      expect(persistence.delete).toHaveBeenCalledWith('job-msg');
      expect(mockFetchTypingChannel).not.toHaveBeenCalled();
      expect(responseSender.sendResponse).not.toHaveBeenCalled();
    });

    it('still notifies at the exact EXPIRED_NOTICE_MAX_AGE_MS boundary', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-26T20:00:00.000Z') });
      try {
        persistence.scanAll.mockResolvedValue([
          messageEntry({ startTime: Date.now() - EXPIRED_NOTICE_MAX_AGE_MS }),
        ]);

        const stats = await recovery.run();

        expect(stats).toMatchObject({
          entriesExpired: 1,
          entriesDiscarded: 1,
          discardNoticesSent: 1,
        });
        expect(mockFetchTypingChannel).toHaveBeenCalledTimes(1);
        expect(responseSender.sendResponse).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('caps expired-context fetches at MAX_EXPIRED_DISCARD_NOTICES while deleting all and resuming live entries', async () => {
      const expiredWithinCutoff = Array.from({ length: MAX_EXPIRED_DISCARD_NOTICES + 5 }, (_, i) =>
        messageEntry({
          jobId: `job-exp-${i}`,
          startTime: Date.now() - TRACKED_JOB_MAX_LIFETIME_MS - 1000,
        })
      );
      const tooOld = messageEntry({
        jobId: 'job-too-old',
        startTime: Date.now() - EXPIRED_NOTICE_MAX_AGE_MS - 1000,
      });
      const live = slashEntry({ jobId: 'job-live', startTime: Date.now() - 30_000 });
      persistence.scanAll.mockResolvedValue([tooOld, ...expiredWithinCutoff, live]);

      const stats = await recovery.run();

      expect(stats).toEqual({
        entriesScanned: MAX_EXPIRED_DISCARD_NOTICES + 7,
        entriesResumed: 1,
        entriesDiscarded: MAX_EXPIRED_DISCARD_NOTICES + 6,
        entriesExpired: MAX_EXPIRED_DISCARD_NOTICES + 6,
        discardNoticesSent: MAX_EXPIRED_DISCARD_NOTICES,
      });
      // Too-old skipped before consuming budget; MAX_EXPIRED_DISCARD_NOTICES expired + 1 live fetched.
      expect(mockFetchTypingChannel).toHaveBeenCalledTimes(MAX_EXPIRED_DISCARD_NOTICES + 1);
      expect(persistence.delete).toHaveBeenCalledTimes(MAX_EXPIRED_DISCARD_NOTICES + 6);
      expect(responseSender.sendResponse).toHaveBeenCalledTimes(MAX_EXPIRED_DISCARD_NOTICES);
    });

    it('falls back to channel.send when responseSender fails and continues after total notice failure', async () => {
      responseSender.sendResponse
        .mockRejectedValueOnce(new Error('webhook down'))
        .mockRejectedValueOnce(new Error('webhook down'));
      channel.send
        .mockResolvedValueOnce({ id: 'fb-1' })
        .mockRejectedValueOnce(new Error('channel missing perms'));
      persistence.scanAll.mockResolvedValue([
        messageEntry({ jobId: 'job-fb', startTime: Date.now() - TRACKED_JOB_MAX_LIFETIME_MS - 1 }),
        messageEntry({
          jobId: 'job-fail',
          startTime: Date.now() - TRACKED_JOB_MAX_LIFETIME_MS - 1,
        }),
        slashEntry({ jobId: 'job-ok', startTime: Date.now() - 30_000 }),
      ]);

      const stats = await recovery.run();

      expect(stats).toMatchObject({
        entriesExpired: 2,
        entriesDiscarded: 2,
        discardNoticesSent: 1,
        entriesResumed: 1,
      });
      expect(channel.send).toHaveBeenCalledTimes(2);
      expect(channel.send).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining(USER_ERROR_MESSAGES[ApiErrorCategory.TIMEOUT])
      );
      expect(persistence.delete).toHaveBeenCalledWith('job-fail');
    });

    it('adopts an entry that is just inside the lifetime bound', async () => {
      // Pins the boundary in the other direction, so the gate above cannot be
      // satisfied by a comparison that rejects everything.
      persistence.scanAll.mockResolvedValue([
        messageEntry({ startTime: Date.now() - (TRACKED_JOB_MAX_LIFETIME_MS - 5000) }),
      ]);

      await expect(recovery.run()).resolves.toMatchObject({ entriesResumed: 1, entriesExpired: 0 });
    });

    it('keeps processing after one entry throws', async () => {
      persistence.scanAll.mockResolvedValue([messageEntry({ jobId: 'job-bad' }), slashEntry()]);
      jobTracker.trackJob.mockImplementationOnce(() => {
        throw new Error('adoption exploded');
      });

      const stats = await recovery.run();

      expect(stats.entriesResumed).toBe(1);
      expect(jobTracker.trackJob).toHaveBeenCalledTimes(2);
    });

    it('recovers every entry in a multi-entry scan', async () => {
      persistence.scanAll.mockResolvedValue([messageEntry(), slashEntry()]);

      const stats = await recovery.run();

      expect(stats).toMatchObject({ entriesScanned: 2, entriesResumed: 2 });
    });
  });
});
