import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordAPIError, RESTJSONErrorCodes, type Message } from 'discord.js';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import type { ProxyMessageLookupResult } from '@tzurot/common-types/services/pluralKitMessageLookup';

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

const lookupPluralKitMessageMock = vi.hoisted(() => vi.fn());

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => loggerMocks,
  };
});

vi.mock('@tzurot/common-types/services/pluralKitMessageLookup', () => ({
  lookupPluralKitMessage: lookupPluralKitMessageMock,
}));

import {
  handleReleasedSurvivor,
  handoffReleasedSurvivor,
  isHeldMessageGone,
  isReleasedSurvivorCycleCurrent,
} from './heldMessageCheck.js';
import type { PendingSurvivorRelease } from './coalescingHoldability.js';
import type { StartFanOutInput } from './multiTagCoordinatorHelpers.js';

const SECRET_CONTENT = 'ZZSECRET_MESSAGE_CONTENTZZ';

function apiError(code: number, status = 404): DiscordAPIError {
  return new DiscordAPIError(
    { code, message: 'Discord API error' },
    code,
    status,
    'GET',
    '/channels/c1/messages/m1',
    {}
  );
}

function buildMessage(
  id: string,
  fetchMock?: ReturnType<typeof vi.fn>,
  channelOverride?: unknown,
  createdTimestamp = 1_000
): Message {
  return {
    id,
    content: SECRET_CONTENT,
    createdTimestamp,
    channel:
      channelOverride !== undefined
        ? channelOverride
        : fetchMock !== undefined
          ? { id: 'channel-1', messages: { fetch: fetchMock } }
          : undefined,
  } as unknown as Message;
}

function allLoggedText(): string {
  return Object.values(loggerMocks)
    .flatMap(fn => fn.mock.calls.flat())
    .map(value =>
      JSON.stringify(value, (_key, part: unknown) =>
        part instanceof Error ? `${part.name} ${part.message}` : part
      )
    )
    .join('\n');
}

describe('isHeldMessageGone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns false when the live fetch succeeds, passing force: true and skipping the repost lookup', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ id: 'msg-alive' });
    const message = buildMessage('msg-alive', fetchMock);

    await expect(isHeldMessageGone(message)).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith({ message: 'msg-alive', force: true });
    expect(lookupPluralKitMessageMock).not.toHaveBeenCalled();
    expect(loggerMocks.info).not.toHaveBeenCalled();
    expect(loggerMocks.debug).not.toHaveBeenCalled();
  });

  it('returns true on 10008 (UnknownMessage) when PluralKit answers not-found', async () => {
    const fetchMock = vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownMessage));
    lookupPluralKitMessageMock.mockResolvedValue({
      kind: 'not-found',
    } satisfies ProxyMessageLookupResult);
    const message = buildMessage('1400000000000000001', fetchMock);

    await expect(isHeldMessageGone(message)).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledWith({ message: '1400000000000000001', force: true });
    expect(lookupPluralKitMessageMock).toHaveBeenCalledTimes(1);
    expect(lookupPluralKitMessageMock).toHaveBeenCalledWith('1400000000000000001');
    expect(allLoggedText()).not.toContain(SECRET_CONTENT);
  });

  it('returns false on 10008 when PluralKit answers found, with one info log carrying the message id', async () => {
    const fetchMock = vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownMessage));
    lookupPluralKitMessageMock.mockResolvedValue({
      kind: 'found',
      copyId: '1400000000000000002',
      originalId: '1400000000000000001',
    } satisfies ProxyMessageLookupResult);
    const message = buildMessage('1400000000000000001', fetchMock);

    await expect(isHeldMessageGone(message)).resolves.toBe(false);

    expect(lookupPluralKitMessageMock).toHaveBeenCalledTimes(1);
    expect(lookupPluralKitMessageMock).toHaveBeenCalledWith('1400000000000000001');
    expect(loggerMocks.info).toHaveBeenCalledTimes(1);
    expect(loggerMocks.info).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: '1400000000000000001' }),
      expect.any(String)
    );
    expect(loggerMocks.debug).not.toHaveBeenCalled();
    expect(allLoggedText()).not.toContain(SECRET_CONTENT);
  });

  it.each([false, true])(
    'returns false on 10008 when PluralKit answers unavailable (rateLimited=%s), with one debug log and no retry',
    async rateLimited => {
      const fetchMock = vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownMessage));
      lookupPluralKitMessageMock.mockResolvedValue({
        kind: 'unavailable',
        rateLimited,
      } satisfies ProxyMessageLookupResult);
      const message = buildMessage('1400000000000000003', fetchMock);

      await expect(isHeldMessageGone(message)).resolves.toBe(false);

      expect(lookupPluralKitMessageMock).toHaveBeenCalledTimes(1);
      expect(lookupPluralKitMessageMock).toHaveBeenCalledWith('1400000000000000003');
      expect(loggerMocks.debug).toHaveBeenCalledTimes(1);
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: '1400000000000000003', rateLimited }),
        expect.any(String)
      );
      expect(loggerMocks.info).not.toHaveBeenCalled();
      expect(allLoggedText()).not.toContain(SECRET_CONTENT);
    }
  );

  it('returns false on 50013 (MissingPermissions), logs debug with messageId and err, and skips the repost lookup', async () => {
    const err = apiError(RESTJSONErrorCodes.MissingPermissions, 403);
    const fetchMock = vi.fn().mockRejectedValue(err);
    const message = buildMessage('msg-50013', fetchMock);

    await expect(isHeldMessageGone(message)).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledWith({ message: 'msg-50013', force: true });
    expect(lookupPluralKitMessageMock).not.toHaveBeenCalled();
    expect(loggerMocks.debug).toHaveBeenCalledTimes(1);
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'msg-50013', err }),
      expect.any(String)
    );
    expect(allLoggedText()).not.toContain(SECRET_CONTENT);
  });

  it('returns false on a plain Error, logs debug with messageId and err, and skips the repost lookup', async () => {
    const err = new Error('network hiccup');
    const fetchMock = vi.fn().mockRejectedValue(err);
    const message = buildMessage('msg-plain-err', fetchMock);

    await expect(isHeldMessageGone(message)).resolves.toBe(false);

    expect(fetchMock).toHaveBeenCalledWith({ message: 'msg-plain-err', force: true });
    expect(lookupPluralKitMessageMock).not.toHaveBeenCalled();
    expect(loggerMocks.debug).toHaveBeenCalledTimes(1);
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'msg-plain-err', err }),
      expect.any(String)
    );
    expect(allLoggedText()).not.toContain(SECRET_CONTENT);
  });

  it('returns false without fetching or calling the lookup when the channel has no messages manager', async () => {
    const noMessagesChannel = buildMessage('msg-no-mgr', undefined, { id: 'channel-1' });
    const nullMessagesChannel = buildMessage('msg-null-mgr', undefined, {
      id: 'channel-1',
      messages: null,
    });
    const noChannel = buildMessage('msg-no-chan');

    await expect(isHeldMessageGone(noMessagesChannel)).resolves.toBe(false);
    await expect(isHeldMessageGone(nullMessagesChannel)).resolves.toBe(false);
    await expect(isHeldMessageGone(noChannel)).resolves.toBe(false);

    expect(lookupPluralKitMessageMock).not.toHaveBeenCalled();
    expect(loggerMocks.info).not.toHaveBeenCalled();
    expect(loggerMocks.debug).not.toHaveBeenCalled();
  });

  describe('lookup grace window, copy-id check, timing, and error fallback', () => {
    const FIXED_NOW = 1_700_000_100_000;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(FIXED_NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns false on 10008 when PluralKit answers not-found for a message younger than LOOKUP_GRACE_MS', async () => {
      const fetchMock = vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownMessage));
      lookupPluralKitMessageMock.mockResolvedValue({
        kind: 'not-found',
      } satisfies ProxyMessageLookupResult);
      const youngAgeMs = PROXY_REPOST.LOOKUP_GRACE_MS - 1;
      const message = buildMessage(
        '1400000000000000010',
        fetchMock,
        undefined,
        FIXED_NOW - youngAgeMs
      );

      await expect(isHeldMessageGone(message)).resolves.toBe(false);

      expect(lookupPluralKitMessageMock).toHaveBeenCalledTimes(1);
      expect(lookupPluralKitMessageMock).toHaveBeenCalledWith('1400000000000000010');
      expect(loggerMocks.debug).toHaveBeenCalledTimes(1);
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: '1400000000000000010',
          ageMs: youngAgeMs,
          elapsedMs: expect.any(Number),
        }),
        expect.any(String)
      );
      expect(loggerMocks.info).not.toHaveBeenCalled();
      expect(allLoggedText()).not.toContain(SECRET_CONTENT);
    });

    it.each([
      ['at grace boundary', PROXY_REPOST.LOOKUP_GRACE_MS],
      ['past grace boundary', PROXY_REPOST.LOOKUP_GRACE_MS + 10_000],
    ])(
      'returns true on 10008 when PluralKit answers not-found for a message %s',
      async (_label, ageMs) => {
        const fetchMock = vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownMessage));
        lookupPluralKitMessageMock.mockResolvedValue({
          kind: 'not-found',
        } satisfies ProxyMessageLookupResult);
        const message = buildMessage(
          '1400000000000000011',
          fetchMock,
          undefined,
          FIXED_NOW - ageMs
        );

        await expect(isHeldMessageGone(message)).resolves.toBe(true);

        expect(loggerMocks.debug).toHaveBeenCalledTimes(1);
        expect(loggerMocks.debug).toHaveBeenCalledWith(
          expect.objectContaining({
            messageId: '1400000000000000011',
            elapsedMs: expect.any(Number),
          }),
          expect.any(String)
        );
        expect(allLoggedText()).not.toContain(SECRET_CONTENT);
      }
    );

    it('returns true on 10008 when PluralKit answers found but the held message is the copy, not the original', async () => {
      const fetchMock = vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownMessage));
      lookupPluralKitMessageMock.mockResolvedValue({
        kind: 'found',
        copyId: '1400000000000000022',
        originalId: '1400000000000000021',
      } satisfies ProxyMessageLookupResult);
      const message = buildMessage(
        '1400000000000000022',
        fetchMock,
        undefined,
        FIXED_NOW - PROXY_REPOST.LOOKUP_GRACE_MS - 5_000
      );

      await expect(isHeldMessageGone(message)).resolves.toBe(true);

      expect(lookupPluralKitMessageMock).toHaveBeenCalledTimes(1);
      expect(lookupPluralKitMessageMock).toHaveBeenCalledWith('1400000000000000022');
      expect(loggerMocks.info).not.toHaveBeenCalled();
      expect(loggerMocks.debug).toHaveBeenCalledTimes(1);
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: '1400000000000000022',
          originalId: '1400000000000000021',
          elapsedMs: expect.any(Number),
        }),
        expect.any(String)
      );
      expect(allLoggedText()).not.toContain(SECRET_CONTENT);
    });

    it('logs elapsed ms across fetch and lookup on the 10008 path', async () => {
      const fetchMock = vi.fn().mockImplementation(async () => {
        vi.advanceTimersByTime(50);
        throw apiError(RESTJSONErrorCodes.UnknownMessage);
      });
      lookupPluralKitMessageMock.mockImplementation(async () => {
        vi.advanceTimersByTime(120);
        return { kind: 'not-found' } satisfies ProxyMessageLookupResult;
      });
      const message = buildMessage(
        '1400000000000000030',
        fetchMock,
        undefined,
        FIXED_NOW - PROXY_REPOST.LOOKUP_GRACE_MS - 1_000
      );

      await expect(isHeldMessageGone(message)).resolves.toBe(true);

      expect(loggerMocks.debug).toHaveBeenCalledTimes(1);
      expect(loggerMocks.debug).toHaveBeenCalledWith(
        expect.objectContaining({
          messageId: '1400000000000000030',
          elapsedMs: 170,
        }),
        expect.any(String)
      );
      expect(allLoggedText()).not.toContain(SECRET_CONTENT);
    });

    it('treats a plain Error with code UnknownMessage (not DiscordAPIError) as gone-path eligible', async () => {
      const plainCodeError = Object.assign(new Error('Unknown Message'), {
        code: RESTJSONErrorCodes.UnknownMessage,
      });
      expect(plainCodeError).not.toBeInstanceOf(DiscordAPIError);
      const fetchMock = vi.fn().mockRejectedValue(plainCodeError);
      lookupPluralKitMessageMock.mockResolvedValue({
        kind: 'not-found',
      } satisfies ProxyMessageLookupResult);
      const message = buildMessage(
        '1400000000000000040',
        fetchMock,
        undefined,
        FIXED_NOW - PROXY_REPOST.LOOKUP_GRACE_MS - 1_000
      );

      await expect(isHeldMessageGone(message)).resolves.toBe(true);

      expect(lookupPluralKitMessageMock).toHaveBeenCalledTimes(1);
      expect(lookupPluralKitMessageMock).toHaveBeenCalledWith('1400000000000000040');
    });
  });
});

describe('isReleasedSurvivorCycleCurrent', () => {
  it('returns true only when epoch matches, cycleId matches, and entry is not draining', () => {
    expect(
      isReleasedSurvivorCycleCurrent({
        epochAtRelease: 2,
        currentEpoch: 2,
        expectedCycleId: 5,
        currentEntry: { cycleId: 5, drainingRelease: false },
      })
    ).toBe(true);

    expect(
      isReleasedSurvivorCycleCurrent({
        epochAtRelease: 2,
        currentEpoch: 3,
        expectedCycleId: 5,
        currentEntry: { cycleId: 5, drainingRelease: false },
      })
    ).toBe(false);

    expect(
      isReleasedSurvivorCycleCurrent({
        epochAtRelease: 2,
        currentEpoch: 2,
        expectedCycleId: 5,
        currentEntry: { cycleId: 6, drainingRelease: false },
      })
    ).toBe(false);

    expect(
      isReleasedSurvivorCycleCurrent({
        epochAtRelease: 2,
        currentEpoch: 2,
        expectedCycleId: 5,
        currentEntry: undefined,
      })
    ).toBe(false);

    expect(
      isReleasedSurvivorCycleCurrent({
        epochAtRelease: 2,
        currentEpoch: 2,
        expectedCycleId: 5,
        currentEntry: { cycleId: 5, drainingRelease: true },
      })
    ).toBe(false);
  });
});

describe('handoffReleasedSurvivor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('writes the handoff, logs release metadata, and clears an unconsumed handoff after fan-out settles', async () => {
    const pendingReleases = new Map<string, PendingSurvivorRelease>();
    const message = buildMessage('msg-surv');
    const input = { message, channel: { id: 'channel-1' } } as unknown as StartFanOutInput;
    const resolved = { source: 'activation' } as unknown as NonNullable<
      PendingSurvivorRelease['skippedContexts'][number]['resolved']
    >;
    let seenDuringFanOut: PendingSurvivorRelease | undefined;
    const onReleaseFanOut = vi.fn().mockImplementation(async () => {
      seenDuringFanOut = pendingReleases.get('channel-1:pers-1');
    });

    handoffReleasedSurvivor({
      channelId: 'channel-1',
      personalityId: 'pers-1',
      survivor: { input, resolved },
      skipped: [{ messageId: 'msg-skip', authorId: 'u1' }],
      skippedContexts: [],
      previousJobId: 'job-prev',
      reason: 'completion',
      holdStartedAt: Date.now() - 500,
      key: 'channel-1:pers-1',
      cycleId: 9,
      pendingReleases,
      onReleaseFanOut,
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(seenDuringFanOut).toMatchObject({
      cycleId: 9,
      survivorMessageId: 'msg-surv',
      skippedMessages: [{ messageId: 'msg-skip', authorId: 'u1' }],
    });
    expect(pendingReleases.has('channel-1:pers-1')).toBe(false);
    expect(onReleaseFanOut).toHaveBeenCalledWith(
      expect.objectContaining({ slots: [resolved], truncated: false })
    );
    expect(loggerMocks.info).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: 'channel-1',
        personalityId: 'pers-1',
        survivorMessageId: 'msg-surv',
        skippedCount: 1,
      }),
      'Releasing coalesced survivor trigger'
    );
  });
});

describe('handleReleasedSurvivor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs info, invokes onGone with message-gone and lost contexts, and returns held when gone', async () => {
    const fetchMock = vi.fn().mockRejectedValue(apiError(RESTJSONErrorCodes.UnknownMessage));
    lookupPluralKitMessageMock.mockResolvedValue({
      kind: 'not-found',
    } satisfies ProxyMessageLookupResult);
    const message = buildMessage('msg-gone', fetchMock);
    const input = { message, channel: { id: 'channel-1' } } as unknown as StartFanOutInput;
    const skippedContext = {
      input,
    } as unknown as PendingSurvivorRelease['skippedContexts'][number];
    const releaseContext: PendingSurvivorRelease = {
      cycleId: 7,
      survivorMessageId: 'msg-gone',
      skippedMessages: [{ messageId: 'msg-older', authorId: 'u1' }],
      skippedContexts: [skippedContext],
    };
    const onGone = vi.fn().mockResolvedValue(undefined);
    const onAlive = vi.fn();

    const result = await handleReleasedSurvivor(input, 'pers-1', releaseContext, {
      onGone,
      onAlive,
    });

    expect(result).toEqual({ kind: 'held' });
    expect(onAlive).not.toHaveBeenCalled();
    expect(onGone).toHaveBeenCalledWith('channel-1', 'pers-1', 7, 'message-gone', {
      skippedCount: 1,
      skippedContexts: [skippedContext],
    });
    expect(loggerMocks.info).toHaveBeenCalledWith(
      {
        channelId: 'channel-1',
        personalityId: 'pers-1',
        messageId: 'msg-gone',
        skippedCount: 1,
      },
      'Dropping held survivor: message was deleted during hold'
    );
  });

  it('invokes onAlive with survivor submit opts when the message still exists', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ id: 'msg-ok' });
    const message = buildMessage('msg-ok', fetchMock);
    const input = { message, channel: { id: 'channel-1' } } as unknown as StartFanOutInput;
    const releaseContext: PendingSurvivorRelease = {
      cycleId: 3,
      survivorMessageId: 'msg-ok',
      skippedMessages: [{ messageId: 'msg-older', authorId: 'u1' }],
      skippedContexts: [],
    };
    const onGone = vi.fn();
    const onAlive = vi.fn().mockResolvedValue({ kind: 'submitted', jobId: 'job-1' });

    const result = await handleReleasedSurvivor(input, 'pers-1', releaseContext, {
      onGone,
      onAlive,
    });

    expect(result).toEqual({ kind: 'submitted', jobId: 'job-1' });
    expect(onGone).not.toHaveBeenCalled();
    expect(onAlive).toHaveBeenCalledWith({
      skipUserMessageSave: true,
      skippedMessages: [{ messageId: 'msg-older', authorId: 'u1' }],
      skippedContexts: [],
      turnMode: undefined,
    });
  });
});
