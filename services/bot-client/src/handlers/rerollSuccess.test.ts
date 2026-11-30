import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RerollJobContext } from '../services/JobTracker.js';
import type { BegunEdit } from '../utils/editResponse/discordEdit.js';
import {
  deliverRerollSuccess,
  PARTIAL_REROLLED_MESSAGE,
  REROLLED_MESSAGE,
  type RerollSuccessArgs,
} from './rerollSuccess.js';

const mocks = vi.hoisted(() => ({
  updateDiagnosticResponseIds: vi.fn(),
  startRerollVoiceRegen: vi.fn(),
  replySpecSafe: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({
    info: mocks.loggerInfo,
    debug: vi.fn(),
    error: vi.fn(),
    warn: mocks.loggerWarn,
  }),
}));
vi.mock('../utils/gatewayServiceCalls.js', () => ({
  updateDiagnosticResponseIds: mocks.updateDiagnosticResponseIds,
}));
vi.mock('./rerollVoiceRegen.js', () => ({
  startRerollVoiceRegen: mocks.startRerollVoiceRegen,
}));
vi.mock('../ux/render/reply.js', () => ({ replySpecSafe: mocks.replySpecSafe }));

const OLD_IDS = ['111111111111111111', '222222222222222222', '333333333333333333'];

const interaction = {
  user: { id: 'clicker' },
  client: {},
} as unknown as RerollJobContext['interaction'];

function makeApplied(overrides: Partial<BegunEdit> = {}): BegunEdit {
  return { ok: true, messageIds: OLD_IDS, partial: false, ...overrides } as BegunEdit;
}

function makeArgs(overrides: Partial<RerollSuccessArgs> = {}): RerollSuccessArgs {
  return {
    requestId: 'req-1',
    jobId: 'job-1',
    rowId: 'row-1',
    routeKey: OLD_IDS[0],
    channelId: 'chan-1',
    applied: makeApplied(),
    voice: { hadVoice: true, target: { kind: 'dm', channelId: 'chan-1' } },
    committed: { ok: true, removedMemories: 2 },
    ...overrides,
  };
}

const lastReplyText = (): string => JSON.stringify(mocks.replySpecSafe.mock.calls.at(-1)?.[1]);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.updateDiagnosticResponseIds.mockResolvedValue(undefined);
  mocks.replySpecSafe.mockResolvedValue(undefined);
});

describe('deliverRerollSuccess', () => {
  it('replies with the full-success message when every chunk was updated', async () => {
    await deliverRerollSuccess(interaction, makeArgs());

    expect(mocks.replySpecSafe).toHaveBeenCalledTimes(1);
    expect(mocks.replySpecSafe).toHaveBeenCalledWith(interaction, expect.anything());
    expect(lastReplyText()).toContain(REROLLED_MESSAGE);
    expect(lastReplyText()).not.toContain(PARTIAL_REROLLED_MESSAGE);
  });

  it('replies with the partial message when only some chunks could be updated', async () => {
    await deliverRerollSuccess(interaction, makeArgs({ applied: makeApplied({ partial: true }) }));

    expect(lastReplyText()).toContain(PARTIAL_REROLLED_MESSAGE);
    expect(lastReplyText()).not.toContain(REROLLED_MESSAGE);
  });

  it('records the diagnostic response ids for every chunk the edit landed on', async () => {
    await deliverRerollSuccess(interaction, makeArgs());

    expect(mocks.updateDiagnosticResponseIds).toHaveBeenCalledWith('req-1', OLD_IDS);
  });

  it('warns and does not throw when the diagnostic update rejects', async () => {
    mocks.updateDiagnosticResponseIds.mockRejectedValue(new Error('gateway down'));

    await expect(deliverRerollSuccess(interaction, makeArgs())).resolves.toBeUndefined();

    await vi.waitFor(() => {
      expect(mocks.loggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        'Failed to update diagnostic response IDs (reroll)'
      );
    });
  });

  it('logs the delivery with the chunk count, partial flag and removed-memory count', async () => {
    await deliverRerollSuccess(
      interaction,
      makeArgs({
        applied: makeApplied({ partial: true }),
        committed: { ok: true, removedMemories: 5 },
      })
    );

    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      {
        jobId: 'job-1',
        rowId: 'row-1',
        chunks: OLD_IDS.length,
        partial: true,
        removedMemories: 5,
      },
      'Reroll delivered'
    );
  });

  it('starts the voice follow-up with the committed flags and the last chunk id', async () => {
    await deliverRerollSuccess(interaction, makeArgs());

    expect(mocks.startRerollVoiceRegen).toHaveBeenCalledTimes(1);
    expect(mocks.startRerollVoiceRegen).toHaveBeenCalledWith(interaction, {
      voice: { hadVoice: true, target: { kind: 'dm', channelId: 'chan-1' } },
      partial: false,
      committed: true,
      routeKey: OLD_IDS[0],
      channelId: 'chan-1',
      lastChunkId: OLD_IDS[OLD_IDS.length - 1],
      jobId: 'job-1',
      rowId: 'row-1',
    });
  });

  it('still starts the voice follow-up on a partial, uncommitted delivery (gating lives in startRerollVoiceRegen)', async () => {
    await deliverRerollSuccess(
      interaction,
      makeArgs({
        applied: makeApplied({ partial: true }),
        committed: { ok: false, removedMemories: undefined },
      })
    );

    expect(mocks.startRerollVoiceRegen).toHaveBeenCalledWith(
      interaction,
      expect.objectContaining({ partial: true, committed: false })
    );
  });

  it('passes a single-chunk reply through with its only id as the last chunk', async () => {
    await deliverRerollSuccess(
      interaction,
      makeArgs({ applied: makeApplied({ messageIds: [OLD_IDS[0]] }) })
    );

    expect(mocks.startRerollVoiceRegen).toHaveBeenCalledWith(
      interaction,
      expect.objectContaining({ lastChunkId: OLD_IDS[0] })
    );
  });

  it('replies before starting the voice follow-up', async () => {
    await deliverRerollSuccess(interaction, makeArgs());

    const replyOrder = mocks.replySpecSafe.mock.invocationCallOrder[0];
    const voiceOrder = mocks.startRerollVoiceRegen.mock.invocationCallOrder[0];
    expect(replyOrder).toBeLessThan(voiceOrder);
  });
});
