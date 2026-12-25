import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordAPIError, RESTJSONErrorCodes, type Message } from 'discord.js';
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

import { handleReleasedSurvivor, isHeldMessageGone } from './heldMessageCheck.js';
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
  channelOverride?: unknown
): Message {
  return {
    id,
    content: SECRET_CONTENT,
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
