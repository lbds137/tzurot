/**
 * Tests for the slash-error notice. Covers the three outcomes of
 * `deliverSlashErrorNotice`: the responseSender notice, the channel.send
 * fallback, and nothing reaching the user (plus a partial success send, which
 * counts as reached even when the notice fails).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { deliverSlashErrorNotice } from './slashErrorResponse.js';
import { PartialDeliveryError } from '../services/partialDelivery.js';
import type { SlashJobContext } from '../services/JobTracker.js';

vi.mock('../utils/gatewayServiceCalls.js', () => ({
  // settleErrorPathTurn chains `.catch` on this call, so it must return a promise.
  updateDiagnosticResponseIds: vi.fn().mockResolvedValue(undefined),
}));

const failedResult = {
  requestId: 'req-slash-err',
  success: false,
  error: 'upstream broke',
} as unknown as LLMGenerationResult;

function buildJobContext(channelSendWorks: boolean) {
  return {
    kind: 'slash',
    channel: {
      id: 'channel-slash-err',
      send: channelSendWorks
        ? vi.fn().mockResolvedValue({ id: 'fb-1' })
        : vi.fn().mockRejectedValue(new Error('channel send down')),
    },
    guildId: 'guild-slash-err',
    clientId: 'bot-slash-err',
    personality: { id: 'personality-slash-err', name: 'SlashErrBot' },
    personaId: 'persona-slash-err',
    userMessageTime: new Date('2026-05-08T10:00:00Z'),
    isWeighInMode: false,
    triggerMessageIds: undefined,
    turnMode: undefined,
  } as unknown as SlashJobContext;
}

describe('deliverSlashErrorNotice', () => {
  let deps: {
    responseSender: { sendResponse: ReturnType<typeof vi.fn> };
    persistence: { saveAssistantMessageFromFields: ReturnType<typeof vi.fn> };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    deps = {
      responseSender: {
        sendResponse: vi.fn().mockResolvedValue({ chunkMessageIds: ['err-1'] }),
      },
      persistence: {
        saveAssistantMessageFromFields: vi.fn().mockResolvedValue(undefined),
      },
    };
  });

  /** Typed bridge: the test doubles satisfy only the methods the notice calls. */
  function asDeps() {
    return deps as unknown as Parameters<typeof deliverSlashErrorNotice>[0];
  }

  it('returns true when the responseSender notice was sent', async () => {
    const jobContext = buildJobContext(false);

    const reached = await deliverSlashErrorNotice(asDeps(), {
      jobId: 'job-slash-err-1',
      errorContent: 'Error occurred',
      result: failedResult,
      jobContext,
    });

    expect(reached).toBe(true);
    expect(deps.responseSender.sendResponse).toHaveBeenCalledOnce();
    expect(jobContext.channel.send).not.toHaveBeenCalled();
  });

  it('returns true when the responseSender failed and the channel.send fallback delivered', async () => {
    deps.responseSender.sendResponse.mockRejectedValue(new Error('webhook 500'));
    const jobContext = buildJobContext(true);

    const reached = await deliverSlashErrorNotice(asDeps(), {
      jobId: 'job-slash-err-2',
      errorContent: 'Error occurred',
      result: failedResult,
      jobContext,
    });

    expect(reached).toBe(true);
    expect(jobContext.channel.send).toHaveBeenCalledWith('Error occurred');
  });

  it('returns false when both the responseSender and the channel.send fallback fail', async () => {
    deps.responseSender.sendResponse.mockRejectedValue(new Error('webhook 500'));
    const jobContext = buildJobContext(false);

    const reached = await deliverSlashErrorNotice(asDeps(), {
      jobId: 'job-slash-err-3',
      errorContent: 'Error occurred',
      result: failedResult,
      jobContext,
    });

    expect(reached).toBe(false);
    // Nothing reached the user, so no error text is persisted as delivered.
    expect(deps.persistence.saveAssistantMessageFromFields).not.toHaveBeenCalled();
  });

  it('returns true for a partial success send even when the notice and its fallback both fail', async () => {
    deps.responseSender.sendResponse.mockRejectedValue(new Error('webhook 500'));
    const jobContext = buildJobContext(false);
    const partial = new PartialDeliveryError({
      chunkMessageIds: ['id-slash-1'],
      deliveredContent: 'delivered text',
      totalChunks: 2,
      cause: new Error('boom'),
    });

    const reached = await deliverSlashErrorNotice(asDeps(), {
      jobId: 'job-slash-err-4',
      errorContent: 'Error occurred',
      result: failedResult,
      jobContext,
      cause: partial,
    });

    expect(reached).toBe(true);
  });
});
