/**
 * ttsRegen unit tests.
 *
 * Pins what crosses the gateway-call seam (the user, the message id and the
 * channel id), the reattach edit (replace-not-append), the skip/failure/
 * success outcomes, and the fire-and-forget contract: a regeneration failure
 * NEVER throws. The raw long-poll request itself is tested beside its
 * implementation in gatewayServiceCalls.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ChannelType, type ModalSubmitInteraction } from 'discord.js';

const mockRequestTtsRegeneration = vi.hoisted(() => vi.fn());
const mockGetTTSAudio = vi.hoisted(() => vi.fn());
const mockReplySpec = vi.hoisted(() => vi.fn());
const mockLoggerInfo = vi.hoisted(() => vi.fn());
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: mockLoggerInfo, warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('../gatewayServiceCalls.js', () => ({
  requestTtsRegeneration: mockRequestTtsRegeneration,
}));

vi.mock('../../redis.js', () => ({
  redisService: { getTTSAudio: mockGetTTSAudio },
}));

vi.mock('../../ux/render/reply.js', () => ({
  replySpec: mockReplySpec,
}));

import {
  lastChunkHasVoiceAudio,
  regenerateTtsForEditedReply,
  type RegenTarget,
} from './ttsRegen.js';
import { NO_MENTIONS } from './discordEdit.js';

const USER = { id: '900000000000000001', username: 'lila', displayName: 'Lila', bot: false };

function makeInteraction(
  overrides: {
    channelFetch?: (id: string) => unknown;
  } = {}
): ModalSubmitInteraction {
  return {
    user: USER,
    client: {
      user: { id: 'bot-client-id' },
      channels: { fetch: overrides.channelFetch ?? vi.fn() },
    },
  } as unknown as ModalSubmitInteraction;
}

const REGENERATED = {
  status: 'regenerated',
  key: 'tts-audio:job-1',
  contentType: 'audio/ogg',
  personalitySlug: 'my-char',
};

const webhookEditMessage = vi.fn();

const WEBHOOK_TARGET: RegenTarget = {
  kind: 'webhook',
  webhook: { editMessage: webhookEditMessage } as unknown as Extract<
    RegenTarget,
    { kind: 'webhook' }
  >['webhook'],
  threadId: 'thread-1',
};

const CONTEXT = {
  messageId: '444444444444444444',
  lastChunkId: '444444444444444445',
  target: WEBHOOK_TARGET,
};

describe('lastChunkHasVoiceAudio', () => {
  it('is true when the last chunk carries an attachment', () => {
    const chunks = [
      { attachments: new Map() },
      { attachments: new Map([['a', { id: 'att-1' }]]) },
    ] as never[];
    expect(lastChunkHasVoiceAudio(chunks)).toBe(true);
  });

  it('counts the over-size notice file as voice (an attempted clip the edit must re-voice)', () => {
    const chunks = [
      { attachments: new Map([['a', { id: 'att-1', name: 'voice_omitted_too_long.txt' }]]) },
    ] as never[];
    expect(lastChunkHasVoiceAudio(chunks)).toBe(true);
  });

  it('is false when no chunk carries an attachment', () => {
    const chunks = [{ attachments: new Map() }, { attachments: new Map() }] as never[];
    expect(lastChunkHasVoiceAudio(chunks)).toBe(false);
  });

  it('is false for an empty chunk list', () => {
    expect(lastChunkHasVoiceAudio([])).toBe(false);
  });
});

describe('regenerateTtsForEditedReply', () => {
  beforeEach(() => {
    mockReplySpec.mockReset();
    mockGetTTSAudio.mockReset();
    mockRequestTtsRegeneration.mockReset().mockResolvedValue(REGENERATED);
    webhookEditMessage.mockReset().mockResolvedValue(undefined);
  });

  it('sends the acting user, message id and channel id across the gateway-call seam', async () => {
    mockRequestTtsRegeneration.mockResolvedValue({ status: 'skipped' });

    await regenerateTtsForEditedReply(makeInteraction(), CONTEXT);

    expect(mockRequestTtsRegeneration).toHaveBeenCalledTimes(1);
    expect(mockRequestTtsRegeneration).toHaveBeenCalledWith(
      USER,
      { messageId: '444444444444444444' },
      expect.stringMatching(UUID_RE)
    );
  });

  it('passes the SAME minted request id to the gateway call and its log lines', async () => {
    mockRequestTtsRegeneration.mockResolvedValue({ status: 'skipped' });

    await regenerateTtsForEditedReply(makeInteraction(), CONTEXT);

    const sentId = mockRequestTtsRegeneration.mock.calls[0][2] as string;
    expect(sentId).toMatch(UUID_RE);
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: sentId }),
      'TTS regeneration skipped (voice off)'
    );
  });

  it('mints a fresh request id per regeneration', async () => {
    mockRequestTtsRegeneration.mockResolvedValue({ status: 'skipped' });

    await regenerateTtsForEditedReply(makeInteraction(), CONTEXT);
    await regenerateTtsForEditedReply(makeInteraction(), CONTEXT);

    expect(mockRequestTtsRegeneration.mock.calls[0][2]).not.toBe(
      mockRequestTtsRegeneration.mock.calls[1][2]
    );
  });

  it('resolves silently on skipped (no reply, no redis read)', async () => {
    mockRequestTtsRegeneration.mockResolvedValue({ status: 'skipped' });

    await regenerateTtsForEditedReply(makeInteraction(), CONTEXT);

    expect(mockReplySpec).not.toHaveBeenCalled();
    expect(mockGetTTSAudio).not.toHaveBeenCalled();
  });

  it('reattaches the audio to the last chunk via the webhook edit, replacing attachments', async () => {
    mockGetTTSAudio.mockResolvedValue(Buffer.from('ogg-bytes'));

    await regenerateTtsForEditedReply(makeInteraction(), CONTEXT);

    expect(webhookEditMessage).toHaveBeenCalledTimes(1);
    const [editId, payload] = webhookEditMessage.mock.calls[0];
    expect(editId).toBe('444444444444444445');
    expect(payload.threadId).toBe('thread-1');
    expect(payload.allowedMentions).toEqual(NO_MENTIONS);
    // Seam assertion: `attachments: []` makes the edit REPLACE the message's
    // attachments, so a clear step that failed earlier cannot leave two clips.
    expect(payload.attachments).toEqual([]);
    expect(payload.files).toHaveLength(1);
    expect(payload.files[0].name).toMatch(/^bot-client-id-my-char-[0-9a-z]+\.ogg$/);
    expect(mockReplySpec).not.toHaveBeenCalled();
  });

  it('warns via the catalog when the audio expires before reattach', async () => {
    mockGetTTSAudio.mockResolvedValue(null);

    await regenerateTtsForEditedReply(makeInteraction(), CONTEXT);

    expect(mockReplySpec).toHaveBeenCalledTimes(1);
    const spec = mockReplySpec.mock.calls[0][1];
    expect(spec.severity).toBe('warning');
    expect(spec.text).toContain("couldn't be regenerated");
  });

  it('warns instead of throwing when the gateway request fails', async () => {
    mockRequestTtsRegeneration.mockRejectedValue(new Error('TTS regeneration request failed: 504'));

    await expect(regenerateTtsForEditedReply(makeInteraction(), CONTEXT)).resolves.toBeUndefined();
    expect(mockReplySpec).toHaveBeenCalledTimes(1);
    const spec = mockReplySpec.mock.calls[0][1];
    expect(spec.severity).toBe('warning');
  });

  it('fetches the DM channel and edits the message on the dm path, replacing attachments', async () => {
    const messageEdit = vi.fn().mockResolvedValue(undefined);
    const messagesFetch = vi.fn().mockResolvedValue({ edit: messageEdit });
    const interaction = makeInteraction({
      channelFetch: vi
        .fn()
        .mockResolvedValue({ type: ChannelType.DM, messages: { fetch: messagesFetch } }),
    });
    mockGetTTSAudio.mockResolvedValue(Buffer.from('ogg-bytes'));

    await regenerateTtsForEditedReply(interaction, {
      ...CONTEXT,
      target: { kind: 'dm', channelId: 'dm-channel-1' },
    });

    expect(messagesFetch).toHaveBeenCalledWith('444444444444444445');
    expect(messageEdit).toHaveBeenCalledTimes(1);
    expect(messageEdit.mock.calls[0][0].files).toHaveLength(1);
    expect(messageEdit.mock.calls[0][0].attachments).toEqual([]);
  });

  it('does not throw when the warning followUp itself fails', async () => {
    mockRequestTtsRegeneration.mockRejectedValue(new Error('network down'));
    mockReplySpec.mockRejectedValue(new Error('interaction expired'));

    await expect(regenerateTtsForEditedReply(makeInteraction(), CONTEXT)).resolves.toBeUndefined();
  });
});
