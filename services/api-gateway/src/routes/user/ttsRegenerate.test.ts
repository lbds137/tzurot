import { describe, it, expect, vi, beforeEach } from 'vitest';
import { JobType } from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { ErrorCode } from '../../types.js';
import { handleTtsRegenerate } from './ttsRegenerate.js';
import type { RouteDeps } from '../routeDeps.js';

const mocks = vi.hoisted(() => ({
  logInfo: vi.fn(),
  logError: vi.fn(),
  resolveRequest: vi.fn(),
  findEditableRow: vi.fn(),
  addValidatedJob: vi.fn(),
  sendError: vi.fn(),
  sendContractSuccess: vi.fn(),
  sendZodError: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({
    info: mocks.logInfo,
    error: mocks.logError,
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));
vi.mock('./historyEdit.js', () => ({
  resolveRequest: mocks.resolveRequest,
  findEditableRow: mocks.findEditableRow,
}));
vi.mock('../../utils/zodHelpers.js', () => ({ sendZodError: mocks.sendZodError }));
vi.mock('../../utils/validatedQueue.js', () => ({ addValidatedJob: mocks.addValidatedJob }));
vi.mock('../../utils/responseHelpers.js', () => ({
  sendError: mocks.sendError,
  sendContractSuccess: mocks.sendContractSuccess,
}));

const MESSAGE_ID = '123456789012345678';
const ROW_CHANNEL_ID = '123456789012345699';
const RESOLVED = { messageId: 'msg-1', ownerScope: {}, ownerAccess: false };
const ROW = {
  id: 'row-1',
  content: 'the edited voiced reply.',
  discordMessageId: ['msg-1'],
  personaId: 'persona-1',
  personalityId: 'pers-1',
  channelId: ROW_CHANNEL_ID,
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

function makeDeps(overrides: { aiQueue?: object; queueEvents?: object } = {}) {
  return {
    prisma: {
      persona: {
        findFirst: vi.fn().mockResolvedValue({ owner: { discordId: 'user-1' } }),
      },
      personality: {
        findFirst: vi.fn().mockResolvedValue({ id: 'pers-1', voiceEnabled: true, slug: 'r-voice' }),
      },
    },
    aiQueue: { add: vi.fn() },
    queueEvents: {},
    cascadeResolver: {
      resolveOverrides: vi.fn().mockResolvedValue({ voiceResponseMode: 'always' }),
    },
    ...overrides,
  } as unknown as RouteDeps;
}

/** A response double that records `once` listeners so a test can fire `close`. */
function makeRes(writableEnded = false) {
  const listeners = new Map<string, () => void>();
  return {
    writableEnded,
    once: vi.fn((event: string, cb: () => void) => {
      listeners.set(event, cb);
    }),
    off: vi.fn((event: string) => {
      listeners.delete(event);
    }),
    emit: (event: string) => listeners.get(event)?.(),
  };
}

function makeJob(result: unknown, waitError?: Error) {
  const waitUntilFinished = vi.fn(async () => {
    if (waitError !== undefined) {
      throw waitError;
    }
    return result;
  });
  return {
    id: 'tts-regenerate-job-1',
    waitUntilFinished,
    getState: vi.fn().mockResolvedValue('waiting'),
    remove: vi.fn().mockResolvedValue(undefined),
  };
}

describe('handleTtsRegenerate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveRequest.mockReturnValue(RESOLVED);
    mocks.findEditableRow.mockResolvedValue(ROW);
  });

  const USER_REQ = {
    userId: 'user-1',
    body: { messageId: MESSAGE_ID },
    headers: {},
  } as never;

  it('answers serviceUnavailable when the BullMQ queue is not wired', async () => {
    const handler = handleTtsRegenerate({
      ...makeDeps(),
      aiQueue: undefined,
    } as unknown as RouteDeps);

    await handler(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendError).toHaveBeenCalledTimes(1);
    expect(mocks.sendError.mock.calls[0][1]).toMatchObject({
      error: ErrorCode.SERVICE_UNAVAILABLE,
    });
  });

  it('404s when the owner-scoped lookup finds no row', async () => {
    mocks.findEditableRow.mockResolvedValue(null);

    await handleTtsRegenerate(makeDeps())(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendError).toHaveBeenCalledTimes(1);
    expect(mocks.sendError.mock.calls[0][1]).toMatchObject({ error: ErrorCode.NOT_FOUND });
  });

  it('skips without enqueueing (no bill) when the personality is voice-disabled', async () => {
    const deps = makeDeps();
    (deps.prisma.personality.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'pers-1',
      voiceEnabled: false,
      slug: 'r-voice',
    });

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendContractSuccess).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      status: 'skipped',
    });
    expect(mocks.addValidatedJob).not.toHaveBeenCalled();
  });

  it('skips when the cascade resolves Voice Response Mode to never', async () => {
    const deps = makeDeps();
    (
      (deps.cascadeResolver as unknown as { resolveOverrides: ReturnType<typeof vi.fn> })
        .resolveOverrides as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ voiceResponseMode: 'never' });

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendContractSuccess).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      status: 'skipped',
    });
    expect(mocks.addValidatedJob).not.toHaveBeenCalled();
  });

  it('fails closed: skips when the cascade resolves no Voice Response Mode', async () => {
    const deps = makeDeps();
    (
      deps.cascadeResolver as unknown as { resolveOverrides: ReturnType<typeof vi.fn> }
    ).resolveOverrides.mockResolvedValue({});

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendContractSuccess).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      status: 'skipped',
    });
    expect(mocks.addValidatedJob).not.toHaveBeenCalled();
  });

  it('skips without enqueueing when never is set on the stored row channel', async () => {
    const deps = makeDeps();
    const resolveOverrides = (
      deps.cascadeResolver as unknown as { resolveOverrides: ReturnType<typeof vi.fn> }
    ).resolveOverrides;
    // A call with any other channel resolves to the always-on baseline.
    resolveOverrides.mockImplementation(async (_user: string, _pers: string, channel?: string) => ({
      voiceResponseMode: channel === ROW_CHANNEL_ID ? 'never' : 'always',
    }));

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(resolveOverrides).toHaveBeenCalledWith('user-1', 'pers-1', ROW_CHANNEL_ID);
    expect(mocks.sendContractSuccess).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      status: 'skipped',
    });
    expect(mocks.addValidatedJob).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', ' \n\t '],
  ])('skips without enqueueing when the stored reply is %s', async (_label, content) => {
    mocks.findEditableRow.mockResolvedValue({ ...ROW, content });
    const deps = makeDeps();

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendContractSuccess).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      status: 'skipped',
    });
    expect(mocks.addValidatedJob).not.toHaveBeenCalled();
    expect(
      (deps.aiQueue as unknown as { add: ReturnType<typeof vi.fn> }).add
    ).not.toHaveBeenCalled();
  });

  it('rejects a body without a valid messageId before any lookup or enqueue', async () => {
    const req = { userId: 'user-1', headers: {}, body: { messageId: 'msg-1' } } as never;

    await handleTtsRegenerate(makeDeps())(req, makeRes() as never, vi.fn());

    expect(mocks.sendZodError).toHaveBeenCalledTimes(1);
    expect(mocks.findEditableRow).not.toHaveBeenCalled();
    expect(mocks.addValidatedJob).not.toHaveBeenCalled();
  });

  it('reads the message id from the body (the route has no path param)', async () => {
    await handleTtsRegenerate(makeDeps())(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.resolveRequest).toHaveBeenCalledWith(USER_REQ, expect.anything(), MESSAGE_ID);
  });

  it('enqueues the TtsRegenerate job with the stored text and long-polls its completion', async () => {
    const deps = makeDeps();
    const job = makeJob({ status: 'regenerated', key: 'k', contentType: 'audio/ogg' });
    mocks.addValidatedJob.mockResolvedValue(job);

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.addValidatedJob).toHaveBeenCalledWith(
      deps.aiQueue,
      JobType.TtsRegenerate,
      expect.objectContaining({
        jobType: JobType.TtsRegenerate,
        text: ROW.content,
        userId: 'user-1',
        // An ordinary caller pays for their own reply: payer === author.
        payerUserId: 'user-1',
        personalityId: 'pers-1',
        channelId: ROW_CHANNEL_ID,
        responseDestination: { type: 'api' },
      }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^tts-regenerate-/),
        // Seam: a retry would re-bill the synthesis and outlive the long-poll.
        attempts: 1,
      })
    );
    expect(job.waitUntilFinished).toHaveBeenCalledWith({}, TIMEOUTS.JOB_WAIT);
    expect(mocks.sendContractSuccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        status: 'regenerated',
        key: 'k',
        contentType: 'audio/ogg',
        personalitySlug: 'r-voice',
      })
    );
  });

  it("uses the reply AUTHOR's id (not the caller's) for the cascade and the job userId", async () => {
    const deps = makeDeps();
    (deps.prisma.persona.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      owner: { discordId: 'author-9' },
    });
    const resolveOverrides = (
      deps.cascadeResolver as unknown as { resolveOverrides: ReturnType<typeof vi.fn> }
    ).resolveOverrides;
    mocks.addValidatedJob.mockResolvedValue(
      makeJob({ status: 'regenerated', key: 'k', contentType: 'audio/ogg' })
    );

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(deps.prisma.persona.findFirst).toHaveBeenCalledWith({
      where: { id: ROW.personaId },
      select: { owner: { select: { discordId: true } } },
    });
    expect(resolveOverrides).toHaveBeenCalledWith('author-9', 'pers-1', ROW_CHANNEL_ID);
    expect(mocks.addValidatedJob.mock.calls[0][2].userId).toBe('author-9');
    // The operator caller, not the author, is the payer.
    expect(mocks.addValidatedJob.mock.calls[0][2].payerUserId).toBe('user-1');
  });

  it('takes the payer from the authenticated caller, never from the body', async () => {
    mocks.addValidatedJob.mockResolvedValue(
      makeJob({ status: 'regenerated', key: 'k', contentType: 'audio/ogg' })
    );
    const req = {
      userId: 'user-1',
      headers: {},
      body: { messageId: MESSAGE_ID, payerUserId: 'smuggled-7' },
    } as never;

    await handleTtsRegenerate(makeDeps())(req, makeRes() as never, vi.fn());

    expect(mocks.addValidatedJob.mock.calls[0][2].payerUserId).toBe('user-1');
  });

  describe('X-Request-ID correlation', () => {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const SUPPLIED = '5b1c0f7e-3a52-4d0e-9a39-0d2f6c1b7a10';

    async function enqueueWithHeader(header: unknown) {
      mocks.addValidatedJob.mockResolvedValue(
        makeJob({ status: 'regenerated', key: 'k', contentType: 'audio/ogg' })
      );
      const req = {
        userId: 'user-1',
        headers: { 'x-request-id': header },
        body: { messageId: MESSAGE_ID },
      } as never;
      await handleTtsRegenerate(makeDeps())(req, makeRes() as never, vi.fn());
      const [, , jobData, opts] = mocks.addValidatedJob.mock.calls[0];
      return { jobData, opts };
    }

    it('adopts a valid UUID header as the job requestId but mints the jobId server-side', async () => {
      const { jobData, opts } = await enqueueWithHeader(SUPPLIED);

      expect(jobData.requestId).toBe(SUPPLIED);
      expect(opts.jobId).toMatch(new RegExp(`^tts-regenerate-${UUID_RE.source.slice(1)}`));
      expect(opts.jobId).not.toContain(SUPPLIED);
    });

    it.each([['not-a-uuid'], [undefined], [['a', 'b']]])(
      'falls back to a fresh UUID for an invalid or missing header (%j)',
      async header => {
        const { jobData, opts } = await enqueueWithHeader(header);

        expect(jobData.requestId).toMatch(UUID_RE);
        expect(opts.jobId).toMatch(new RegExp(`^tts-regenerate-${UUID_RE.source.slice(1)}`));
        expect(opts.jobId).not.toContain(jobData.requestId);
      }
    );
  });

  it('uses the stored row channel for the cascade and the job', async () => {
    const deps = makeDeps();
    mocks.addValidatedJob.mockResolvedValue(makeJob({ status: 'skipped' }));

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(
      (deps.cascadeResolver as unknown as { resolveOverrides: ReturnType<typeof vi.fn> })
        .resolveOverrides
    ).toHaveBeenCalledWith('user-1', 'pers-1', ROW_CHANNEL_ID);
    expect(mocks.addValidatedJob.mock.calls[0][2].channelId).toBe(ROW_CHANNEL_ID);
  });

  describe('client disconnect', () => {
    /** Park the handler in its long-poll, fire `close`, then let the wait finish. */
    async function disconnect(state: string, writableEnded: boolean) {
      const job = makeJob({ status: 'skipped' });
      job.getState.mockResolvedValue(state);
      let release: (value: unknown) => void = () => undefined;
      job.waitUntilFinished.mockImplementation(() => new Promise(resolve => (release = resolve)));
      mocks.addValidatedJob.mockResolvedValue(job);
      const res = makeRes(writableEnded);

      const done = handleTtsRegenerate(makeDeps())(USER_REQ, res as never, vi.fn());
      await vi.waitFor(() => {
        expect(res.once).toHaveBeenCalledWith('close', expect.any(Function));
      });
      res.emit('close');
      // Let the listener's async state read and removal settle.
      await new Promise(resolve => setImmediate(resolve));
      release({ status: 'skipped' });
      await done;
      return job;
    }

    it.each([['waiting'], ['delayed']])('removes a %s job so it never bills', async state => {
      const job = await disconnect(state, false);

      expect(job.remove).toHaveBeenCalledTimes(1);
    });

    it('logs a removed job whose wait then rejects at info, not error, and sends nothing', async () => {
      const job = makeJob(undefined);
      let reject: (err: Error) => void = () => undefined;
      job.waitUntilFinished.mockImplementation(
        () => new Promise((_resolve, rej) => (reject = rej))
      );
      mocks.addValidatedJob.mockResolvedValue(job);
      const res = makeRes();

      const done = handleTtsRegenerate(makeDeps())(USER_REQ, res as never, vi.fn());
      await vi.waitFor(() => {
        expect(res.once).toHaveBeenCalled();
      });
      res.emit('close');
      await new Promise(resolve => setImmediate(resolve));
      reject(new Error('job removed'));
      await done;

      expect(job.remove).toHaveBeenCalledTimes(1);
      expect(mocks.logInfo).toHaveBeenCalledWith(
        { jobId: 'tts-regenerate-job-1' },
        'TTS regenerate job removed after caller disconnect'
      );
      expect(mocks.logError).not.toHaveBeenCalled();
      expect(mocks.sendError).not.toHaveBeenCalled();
    });

    it('leaves an active job alone (its spend has begun)', async () => {
      const job = await disconnect('active', false);

      expect(job.getState).toHaveBeenCalledTimes(1);
      expect(job.remove).not.toHaveBeenCalled();
    });

    it('does nothing when the response was already sent', async () => {
      const job = await disconnect('waiting', true);

      expect(job.getState).not.toHaveBeenCalled();
      expect(job.remove).not.toHaveBeenCalled();
    });

    it('swallows a failed state read (the listener never throws)', async () => {
      const job = makeJob({ status: 'skipped' });
      job.getState.mockRejectedValue(new Error('redis down'));
      job.waitUntilFinished.mockImplementation(() => new Promise(() => undefined));
      mocks.addValidatedJob.mockResolvedValue(job);
      const res = makeRes();

      void handleTtsRegenerate(makeDeps())(USER_REQ, res as never, vi.fn());
      await vi.waitFor(() => {
        expect(res.once).toHaveBeenCalled();
      });
      res.emit('close');
      await new Promise(resolve => setImmediate(resolve));

      expect(job.getState).toHaveBeenCalledTimes(1);
      expect(job.remove).not.toHaveBeenCalled();
    });

    it('detaches the listener once the handler finishes', async () => {
      mocks.addValidatedJob.mockResolvedValue(makeJob({ status: 'skipped' }));
      const res = makeRes();

      await handleTtsRegenerate(makeDeps())(USER_REQ, res as never, vi.fn());

      expect(res.off).toHaveBeenCalledWith('close', expect.any(Function));
    });
  });

  it('404s without enqueueing when the reply author persona cannot be resolved', async () => {
    const deps = makeDeps();
    (deps.prisma.persona.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendError).toHaveBeenCalledTimes(1);
    expect(mocks.sendError.mock.calls[0][1]).toMatchObject({ error: ErrorCode.NOT_FOUND });
    expect(mocks.addValidatedJob).not.toHaveBeenCalled();
  });

  it('does not block regeneration when Voice Response Mode is voice-only', async () => {
    const deps = makeDeps();
    (
      (deps.cascadeResolver as unknown as { resolveOverrides: ReturnType<typeof vi.fn> })
        .resolveOverrides as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ voiceResponseMode: 'voice-only' });
    mocks.addValidatedJob.mockResolvedValue(
      makeJob({ status: 'regenerated', key: 'k', contentType: 'audio/ogg' })
    );

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.addValidatedJob).toHaveBeenCalledTimes(1);
  });

  it('maps a job-level skip to a 200 skipped (the defensive re-check lost the race)', async () => {
    const deps = makeDeps();
    mocks.addValidatedJob.mockResolvedValue(makeJob({ status: 'skipped' }));

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendContractSuccess).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      status: 'skipped',
    });
  });

  it('fails the request when a regenerated result carries no storage key', async () => {
    const deps = makeDeps();
    mocks.addValidatedJob.mockResolvedValue(
      makeJob({ status: 'regenerated', contentType: 'audio/ogg' })
    );

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendError).toHaveBeenCalledTimes(1);
    expect(mocks.sendError.mock.calls[0][1]).toMatchObject({ error: ErrorCode.JOB_FAILED });
  });

  it('maps a rejected wait (job failure or timeout) to jobFailed with the error message', async () => {
    const deps = makeDeps();
    mocks.addValidatedJob.mockResolvedValue(
      makeJob(undefined, new Error('TTS regeneration timed out'))
    );

    await handleTtsRegenerate(deps)(USER_REQ, makeRes() as never, vi.fn());

    expect(mocks.sendError).toHaveBeenCalledTimes(1);
    const call = JSON.stringify(mocks.sendError.mock.calls[0]);
    expect(call).toContain('TTS regeneration timed out');
  });
});
