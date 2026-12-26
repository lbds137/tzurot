/**
 * Tests for multiTagDeliveryFlow. Most behavior is exercised via
 * MultiTagCoordinator.test.ts (integration through the coordinator's
 * public surface), but the flow's pure functions deserve direct
 * coverage so the structural test-colocation rule is satisfied AND so
 * the flow can be tested independently of coordinator wiring.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Message } from 'discord.js';
import { TextChannel } from 'discord.js';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { MULTI_TAG } from '@tzurot/common-types/constants/message';
import {
  deliverAllFailedNotice,
  deliverGroup,
  deliverErroredOutcomes,
  handleAllSlotsUnavailable,
  degradeAndDeliverEarlySlots,
  type DeliveryFlowDeps,
  type ErroredSlotOutcome,
} from './multiTagDeliveryFlow.js';
import type { RuntimeEntry, RuntimeSlot, SlotOutcome } from './multiTagCoordinatorHelpers.js';
import { confirmDelivery, setDmSessionPersonality } from '../utils/gatewayServiceCalls.js';
import { reportJobError } from '../observability/ErrorChannelReporter.js';
import { PartialDeliveryError } from './partialDelivery.js';
// Wiring test only: real SlotDeliveryService wrapping a real
// DiscordResponseSender, to cross the PartialDeliveryError seam the mocked
// `slotDelivery` in every other test in this file can't observe.
import { SlotDeliveryService } from './SlotDeliveryService.js';
import { DiscordResponseSender } from './DiscordResponseSender.js';
import type { ConversationPersistence } from './ConversationPersistence.js';
import type { WebhookManager } from '../utils/WebhookManager.js';

vi.mock('../utils/gatewayServiceCalls.js', () => ({
  confirmDelivery: vi.fn(),
  setDmSessionPersonality: vi.fn(),
  // Needed by the real `partialDelivery.ts` module the wiring test pulls in
  // transitively (via the real SlotDeliveryService) — every other test here
  // mocks `slotDelivery` directly and never reaches this seam.
  updateDiagnosticResponseIds: vi.fn().mockResolvedValue(undefined),
}));

// Only needed for the wiring test's REAL DiscordResponseSender — every other
// test in this file mocks `slotDelivery` directly and never imports the
// module that pulls these in.
vi.mock('../redis.js', () => ({
  redisService: {
    storeWebhookMessage: vi.fn().mockResolvedValue(undefined),
    getWebhookPersonality: vi.fn(),
    getTTSAudio: vi.fn().mockResolvedValue(null),
    checkHealth: vi.fn(),
    close: vi.fn(),
  },
}));

vi.mock('../utils/retentionGatewayCalls.js', () => ({
  reportPersonaDmUndeliverable: vi.fn(),
}));

const mockReportPresetNoticesShown = vi.fn().mockResolvedValue(true);
vi.mock('../utils/presetNoticeGatewayCalls.js', () => ({
  reportPresetNoticesShown: (...args: unknown[]) =>
    (mockReportPresetNoticesShown as (...args: unknown[]) => unknown)(...args),
}));

vi.mock('../observability/ErrorChannelReporter.js', () => {
  const reportJobError = vi.fn();
  return {
    reportJobError,
    // Mirrors the real implementation's no-op-when-absent shape, so existing
    // `vi.mocked(reportJobError)` assertions keep working unchanged for the
    // success-path seam.
    // KEPT IN SYNC BY HAND with reportQuotaFallbackRescue in
    // ErrorChannelReporter.ts — behavior changes there (deny-list routing,
    // rescue-category resolution) are caught only by that file's own tests,
    // not these wiring tests (the reporter's module-level client + dedup
    // caches make exercising the real chain here more fragile than this
    // hand-mirror).
    reportQuotaFallbackRescue: (
      result: { metadata?: { quotaFallback?: unknown } } | undefined,
      personalityName: string | undefined
    ) => {
      if (result?.metadata?.quotaFallback !== undefined) {
        reportJobError(result, personalityName);
      }
    },
  };
});

function buildPersonality(name: string, errorMessage?: string): LoadedPersonality {
  return {
    id: `id-${name.toLowerCase()}`,
    slug: name.toLowerCase(),
    displayName: name,
    name,
    errorMessage,
  } as unknown as LoadedPersonality;
}

function buildSlot(
  name: string,
  overrides: Partial<RuntimeSlot> & { personalityErrorMessage?: string } = {}
): RuntimeSlot {
  const { personalityErrorMessage, ...slotOverrides } = overrides;
  return {
    slotIndex: 0,
    personality: buildPersonality(name, personalityErrorMessage),
    personaId: `persona-${name}`,
    source: 'mention',
    isAutoResponse: false,
    jobId: `job-${name}`,
    status: 'completed',
    result: {
      requestId: `req-${name}`,
      success: true,
      content: `Hello from ${name}`,
    },
    ...slotOverrides,
  };
}

function buildEntry(overrides: Partial<RuntimeEntry> = {}): RuntimeEntry {
  const message = {
    id: 'msg-source',
    reply: vi.fn().mockResolvedValue({ id: 'reply-1' }),
  } as unknown as Message;
  const channel = { id: 'channel-1' } as unknown as TypingChannel;
  return {
    groupId: 'group-1',
    sourceMessageId: 'msg-source',
    message,
    channel,
    guildId: 'guild-1',
    clientId: 'bot-1',
    userId: 'user-1',
    userMessageTime: new Date('2026-05-15T10:00:00Z'),
    userMessageContent: 'hi everyone',
    slots: [buildSlot('Alice')],
    createdAt: Date.now(),
    // Throwaway handle for the fixture; never armed for real. 0ms leaves no timer pending.
    timeoutHandle: setTimeout(() => undefined, 0),
    truncated: false,
    maxTags: 5,
    ...overrides,
  };
}

describe('deliverGroup', () => {
  let deps: DeliveryFlowDeps;
  let slotDelivery: {
    deliverSuccess: ReturnType<typeof vi.fn>;
    deliverError: ReturnType<typeof vi.fn>;
    persistPartialDelivery: ReturnType<typeof vi.fn>;
  };
  let persistence: {
    deleteEntry: ReturnType<typeof vi.fn>;
    clearDMBackfillTried: ReturnType<typeof vi.fn>;
    markSlotDelivered: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(confirmDelivery).mockResolvedValue(undefined);
    vi.mocked(setDmSessionPersonality).mockResolvedValue(undefined);
    slotDelivery = {
      deliverSuccess: vi.fn().mockResolvedValue({ chunkMessageIds: ['m1'] }),
      deliverError: vi.fn().mockResolvedValue(true),
      persistPartialDelivery: vi.fn().mockResolvedValue(undefined),
    };
    persistence = {
      deleteEntry: vi.fn().mockResolvedValue(undefined),
      clearDMBackfillTried: vi.fn().mockResolvedValue(undefined),
      markSlotDelivered: vi.fn().mockResolvedValue(undefined),
    };
    deps = {
      slotDelivery: slotDelivery as unknown as DeliveryFlowDeps['slotDelivery'],
      persistence: persistence as unknown as DeliveryFlowDeps['persistence'],
    };
  });

  it('delivers each slot via deliverSuccess in slot order', async () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverSuccess).toHaveBeenCalledTimes(2);
    expect(slotDelivery.deliverError).not.toHaveBeenCalled();
    expect(vi.mocked(reportJobError)).not.toHaveBeenCalled();
  });

  it('skips a slot a prior run already delivered', async () => {
    // MultiTagRecovery sets `alreadyDelivered` from the prior process's
    // slot-delivered marker. Without the skip, a mixed entry's late flush
    // would re-send the message the user already has.
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice', alreadyDelivered: true }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverSuccess).toHaveBeenCalledTimes(1);
    expect(slotDelivery.deliverSuccess.mock.calls[0][0].content).toBe('Hello from Bob');
    expect(slotDelivery.deliverError).not.toHaveBeenCalled();
    // No second marker write for a slot this process never sent.
    expect(persistence.markSlotDelivered).toHaveBeenCalledTimes(1);
    expect(persistence.markSlotDelivered).toHaveBeenCalledWith('job-Bob');
    // confirmDelivery still fires for the already-delivered slot, unlike the
    // timed-out class. The marker is written inside the per-slot loop while
    // the confirm fan-out runs after it, so a marker does not imply the
    // confirm ran — skipping it could strand a real PENDING_DELIVERY row.
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Alice');
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Bob');
  });

  it('reports a failed slot to the error channel with its category and requestId', async () => {
    // The seam this pins: a persona erroring at a user via the prefix-trigger
    // path must reach the owner error channel — the beta.207 smoke test found
    // this path silently bypassing the reporter.
    const result = {
      requestId: 'req-Alice',
      success: false,
      error: '400 not a valid model ID',
      errorInfo: { category: 'api_error' },
    } as unknown as LLMGenerationResult;
    const entry = buildEntry({
      slots: [buildSlot('Alice', { result })],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverError).toHaveBeenCalledOnce();
    expect(vi.mocked(reportJobError)).toHaveBeenCalledWith(result, 'Alice');
  });

  it('reports a successful quota-fallback rescue slot carrying a non-deny-listed category (model_not_found)', async () => {
    // Mirrors MessageHandler's success-path check: a slot that succeeded
    // only because the tier-aware fallback retargeted away from a
    // misconfigured model must still reach the owner channel.
    const result = {
      requestId: 'req-Alice-rescue',
      success: true,
      content: 'Rescued response',
      metadata: {
        quotaFallback: {
          fromModel: 'delisted/model',
          toModel: 'admin/default',
          category: 'model_not_found',
          mode: 'reactive',
        },
      },
    } as unknown as LLMGenerationResult;
    const entry = buildEntry({
      slots: [buildSlot('Alice', { result })],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverSuccess).toHaveBeenCalledOnce();
    expect(vi.mocked(reportJobError)).toHaveBeenCalledWith(result, 'Alice');
  });

  it('routes empty-content "success" through deliverError instead', async () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', {
          result: {
            requestId: 'r1',
            success: true,
            content: '', // Empty
          } as LLMGenerationResult,
        }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverSuccess).not.toHaveBeenCalled();
    expect(slotDelivery.deliverError).toHaveBeenCalledOnce();
  });

  it('routes timed-out slots through deliverError with a synthetic error', async () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { jobId: 'llm-req-Alice', status: 'timedout', result: undefined }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverError).toHaveBeenCalledOnce();
    const synthetic = slotDelivery.deliverError.mock.calls[0][1];
    expect(synthetic.success).toBe(false);
    expect(synthetic.error).toContain('timed out');
    // Synthetic carries structured errorInfo so buildErrorContent can format
    // the user-facing message (with spoiler) instead of returning the
    // generic bot fallback.
    expect(synthetic.errorInfo).toBeDefined();
    expect(synthetic.errorInfo.category).toBe('timeout');
    expect(synthetic.requestId).toBe('req-Alice');
    expect(synthetic.errorInfo.referenceId).toBe('req-Alice');
  });

  it('falls back to the group id for a timed-out slot with no job id', async () => {
    const entry = buildEntry({
      slots: [buildSlot('Alice', { jobId: '', status: 'timedout', result: undefined })],
    });

    await deliverGroup(entry, deps);

    const synthetic = slotDelivery.deliverError.mock.calls[0][1];
    expect(synthetic.requestId).toBe(entry.groupId);
    expect(synthetic.errorInfo.referenceId).toBe(entry.groupId);
  });

  it('skips confirmDelivery for timed-out slots but confirms completed ones', async () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice', status: 'completed' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob', status: 'timedout', result: undefined }),
      ],
    });

    await deliverGroup(entry, deps);

    // Completed slot gets confirmed; timed-out slot does NOT (ai-worker never
    // wrote its JobResult row → confirmDelivery would be a guaranteed 404).
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Alice');
    expect(vi.mocked(confirmDelivery)).not.toHaveBeenCalledWith('job-Bob');
  });

  it('renders the personality error message on safety timeout when configured', async () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', {
          status: 'timedout',
          result: undefined,
          personalityErrorMessage: 'My circuits got fried, sorry darling.',
        }),
      ],
    });

    await deliverGroup(entry, deps);

    const [rendered, synthetic] = slotDelivery.deliverError.mock.calls[0];
    expect(synthetic.personalityErrorMessage).toBe('My circuits got fried, sorry darling.');
    // Rendered output uses the personality's voice, not the generic default.
    expect(rendered).toContain('My circuits got fried');
    expect(rendered).not.toContain('Sorry, I encountered an error');
  });

  it('uses the timeout-category user message when no personality errorMessage is configured', async () => {
    const entry = buildEntry({
      slots: [buildSlot('Alice', { status: 'timedout', result: undefined })],
    });

    await deliverGroup(entry, deps);

    const [rendered] = slotDelivery.deliverError.mock.calls[0];
    // No personalityErrorMessage on the slot's personality, so buildErrorContent
    // falls through to USER_ERROR_MESSAGES[timeout] — the timeout-specific
    // user message, NOT the generic bot fallback.
    expect(rendered).toContain('took too long');
  });

  it('uses UNKNOWN category when a slot has no result and is not timed-out', async () => {
    // Slot ended up at deliverError without a result and without 'timedout'
    // status — rare path that happens when an upstream error path marks the
    // slot 'errored' but doesn't populate result.
    const entry = buildEntry({
      slots: [buildSlot('Alice', { status: 'errored', result: undefined })],
    });

    await deliverGroup(entry, deps);

    const [rendered, synthetic] = slotDelivery.deliverError.mock.calls[0];
    expect(synthetic.error).toBe('No response received');
    expect(synthetic.errorInfo.category).toBe('unknown');
    expect(synthetic.errorInfo.type).toBe('unknown');
    // No personalityErrorMessage configured → falls through to the
    // UNKNOWN category's user message, NOT the generic bot fallback.
    expect(rendered).not.toContain('Sorry, I encountered an error');
  });

  it('overlays personalityErrorMessage when synthesized failure result lacks it', async () => {
    // Path: JobFailureListener or MultiTagRecovery synthesized a failure result
    // and routed it via coordinator.handleJobResult. The synthetic result has
    // `success: false` but no `personalityErrorMessage`. Without the overlay,
    // `??` would short-circuit and the user sees DEFAULT_ERROR instead of the
    // personality's voice.
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', {
          status: 'errored',
          result: {
            requestId: 'r1',
            success: false,
            error: 'Upstream gateway failure',
          } as LLMGenerationResult,
          personalityErrorMessage: 'Static crackles. Did something break?',
        }),
      ],
    });

    await deliverGroup(entry, deps);

    const [rendered, synthetic] = slotDelivery.deliverError.mock.calls[0];
    expect(synthetic.personalityErrorMessage).toBe('Static crackles. Did something break?');
    expect(rendered).toContain('Static crackles');
    expect(rendered).not.toContain('Sorry, I encountered an error');
  });

  it('overlays personalityErrorMessage on completed-but-empty success result', async () => {
    // Path: ai-worker emits success:true with empty content (rare upstream
    // edge — rate-limit soft-fail). hasUsableContent returns false; we route
    // through the error path. The original result has no personalityErrorMessage,
    // so without the overlay the user sees DEFAULT_ERROR.
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', {
          status: 'completed',
          result: {
            requestId: 'r1',
            success: true,
            content: '',
          } as LLMGenerationResult,
          personalityErrorMessage: 'Words escape me, just for a moment.',
        }),
      ],
    });

    await deliverGroup(entry, deps);

    const [rendered, synthetic] = slotDelivery.deliverError.mock.calls[0];
    expect(synthetic.personalityErrorMessage).toBe('Words escape me, just for a moment.');
    expect(rendered).toContain('Words escape me');
    expect(rendered).not.toContain('Sorry, I encountered an error');
  });

  it('preserves an already-set personalityErrorMessage on the result without overwriting', async () => {
    // Sanity: if the upstream already enriched the result, don't replace it
    // with `slot.personality.errorMessage` (which may differ if the persona
    // was edited mid-flight).
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', {
          status: 'errored',
          result: {
            requestId: 'r1',
            success: false,
            error: 'Upstream',
            personalityErrorMessage: 'Original enriched message',
          } as LLMGenerationResult,
          personalityErrorMessage: 'Slot-personality message (should NOT win)',
        }),
      ],
    });

    await deliverGroup(entry, deps);

    const [, synthetic] = slotDelivery.deliverError.mock.calls[0];
    expect(synthetic.personalityErrorMessage).toBe('Original enriched message');
  });

  it('writes slot-delivered marker after each successful slot send', async () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(persistence.markSlotDelivered).toHaveBeenCalledWith('job-Alice');
    expect(persistence.markSlotDelivered).toHaveBeenCalledWith('job-Bob');
    expect(persistence.markSlotDelivered).toHaveBeenCalledTimes(2);
  });

  it('writes slot-delivered marker after error-path delivery too', async () => {
    // `timedout` status → hasUsableContent returns false → routes through
    // deliverError. The marker is still written because the user-visible
    // Discord message DID land (an in-character error message); a recovery
    // re-dispatch would still be a duplicate.
    const entry = buildEntry({
      slots: [buildSlot('Alice', { status: 'timedout', result: undefined, jobId: 'job-Alice' })],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverError).toHaveBeenCalledOnce();
    expect(persistence.markSlotDelivered).toHaveBeenCalledWith('job-Alice');
  });

  it('does NOT write slot-delivered marker when delivery throws', async () => {
    slotDelivery.deliverSuccess.mockRejectedValueOnce(new Error('Discord 500'));
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await deliverGroup(entry, deps);

    // Alice's send threw — no marker. Bob's send succeeded — marker.
    expect(persistence.markSlotDelivered).not.toHaveBeenCalledWith('job-Alice');
    expect(persistence.markSlotDelivered).toHaveBeenCalledWith('job-Bob');
  });

  it('continues delivering remaining slots when one slot throws', async () => {
    slotDelivery.deliverSuccess
      .mockRejectedValueOnce(new Error('first slot exploded'))
      .mockResolvedValueOnce({ chunkMessageIds: ['m2'] });

    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverSuccess).toHaveBeenCalledTimes(2);
    // Alice's send threw, so nothing of her reply reached Discord: her row
    // stays unconfirmed. Bob's reached it, so he is confirmed.
    expect(vi.mocked(confirmDelivery)).not.toHaveBeenCalledWith('job-Alice');
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Bob');
  });

  it("persists a PartialDeliveryError's delivered chunks alone and still delivers the sibling slot", async () => {
    const partial = new PartialDeliveryError({
      chunkMessageIds: ['id-1'],
      deliveredContent: 'delivered text',
      totalChunks: 2,
      cause: new Error('boom'),
    });
    slotDelivery.deliverSuccess
      .mockRejectedValueOnce(partial)
      .mockResolvedValueOnce({ chunkMessageIds: ['m2'] });

    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.persistPartialDelivery).toHaveBeenCalledTimes(1);
    expect(slotDelivery.persistPartialDelivery).toHaveBeenCalledWith(
      partial,
      entry.slots[0].result,
      expect.objectContaining({ personality: entry.slots[0].personality })
    );
    expect(persistence.markSlotDelivered).toHaveBeenCalledWith('job-Alice');
    // Bob's slot still delivers despite Alice's partial-delivery failure.
    expect(slotDelivery.deliverSuccess).toHaveBeenCalledTimes(2);
    expect(persistence.markSlotDelivered).toHaveBeenCalledWith('job-Bob');
  });

  it('does NOT call persistPartialDelivery for a plain Error thrown by deliverSuccess', async () => {
    slotDelivery.deliverSuccess.mockRejectedValueOnce(new Error('plain failure'));
    const entry = buildEntry({
      slots: [buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice' })],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.persistPartialDelivery).not.toHaveBeenCalled();
  });

  it('does not mark or confirm a slot whose error notice never reached Discord', async () => {
    slotDelivery.deliverError.mockResolvedValueOnce(false);
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', {
          status: 'errored',
          jobId: 'job-Alice',
          result: { requestId: 'req-Alice', success: false, error: 'x' } as LLMGenerationResult,
        }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.deliverError).toHaveBeenCalledOnce();
    expect(persistence.markSlotDelivered).not.toHaveBeenCalled();
    expect(vi.mocked(confirmDelivery)).not.toHaveBeenCalled();
  });

  it('confirms a slot whose send was a PartialDeliveryError (its chunks reached Discord)', async () => {
    const partial = new PartialDeliveryError({
      chunkMessageIds: ['id-1'],
      deliveredContent: 'delivered text',
      totalChunks: 2,
      cause: new Error('boom'),
    });
    slotDelivery.deliverSuccess.mockRejectedValueOnce(partial);
    const entry = buildEntry({
      slots: [buildSlot('Alice', { jobId: 'job-Alice' })],
    });

    await deliverGroup(entry, deps);

    expect(slotDelivery.persistPartialDelivery).toHaveBeenCalledOnce();
    expect(persistence.markSlotDelivered).toHaveBeenCalledWith('job-Alice');
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Alice');
  });

  it('appends a truncation notice when entry.truncated is true', async () => {
    const entry = buildEntry({ truncated: true, maxTags: MULTI_TAG.MAX_TAGS });

    await deliverGroup(entry, deps);

    expect(entry.message.reply).toHaveBeenCalledWith(
      `_(Only the first ${MULTI_TAG.MAX_TAGS} tagged characters respond.)_`
    );
  });

  it('quotes the entry cap in the notice, not the in-code default', async () => {
    // The stamped cap is what the resolver applied; an admin change landing
    // between resolution and delivery must not rewrite the number the user
    // sees. 3 is deliberately different from MULTI_TAG.MAX_TAGS.
    const entry = buildEntry({ truncated: true, maxTags: 3 });

    await deliverGroup(entry, deps);

    expect(entry.message.reply).toHaveBeenCalledWith(
      '_(Only the first 3 tagged characters respond.)_'
    );
  });

  it('uses the singular wording at a cap of 1 — the registry floor makes it reachable', async () => {
    const entry = buildEntry({ truncated: true, maxTags: 1 });

    await deliverGroup(entry, deps);

    expect(entry.message.reply).toHaveBeenCalledWith(
      '_(Only the first 1 tagged character responds.)_'
    );
  });

  it('does NOT append a truncation notice when entry.truncated is false', async () => {
    const entry = buildEntry({ truncated: false });

    await deliverGroup(entry, deps);

    expect(entry.message.reply).not.toHaveBeenCalled();
  });

  it('confirms delivery for each slot and deletes the Redis entry', async () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await deliverGroup(entry, deps);

    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Alice');
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Bob');
    expect(persistence.deleteEntry).toHaveBeenCalledOnce();
  });

  it('writes DM session state + clears backfill sentinel for DM channels', async () => {
    const entry = buildEntry({
      guildId: null,
      slots: [
        buildSlot('Alice', { slotIndex: 0, jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await deliverGroup(entry, deps);

    // Bob is textually-last mention → new active session
    expect(vi.mocked(setDmSessionPersonality)).toHaveBeenCalledWith(entry.channel.id, 'bob');
    // Backfill sentinel cleared so post-activation bare DMs take the fast path
    expect(persistence.clearDMBackfillTried).toHaveBeenCalledWith(entry.channel.id);
  });

  it('does NOT write DM session state for guild channels', async () => {
    const entry = buildEntry({ guildId: 'guild-1' });

    await deliverGroup(entry, deps);

    expect(vi.mocked(setDmSessionPersonality)).not.toHaveBeenCalled();
    expect(persistence.clearDMBackfillTried).not.toHaveBeenCalled();
  });

  it('still completes cleanup when persistence.deleteEntry rejects', async () => {
    persistence.deleteEntry.mockRejectedValue(new Error('Redis blip'));

    const entry = buildEntry();

    // Should not throw — Redis TTL will reclaim
    await expect(deliverGroup(entry, deps)).resolves.toBeUndefined();
  });

  it('swallows truncation-notice send failures without breaking cleanup', async () => {
    const message = {
      id: 'msg-source',
      reply: vi.fn().mockRejectedValue(new Error('Discord refused')),
    } as unknown as Message;
    const entry = buildEntry({ message, truncated: true });

    await expect(deliverGroup(entry, deps)).resolves.toBeUndefined();
    // Confirmation cleanup still ran despite the failed notice
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalled();
    expect(persistence.deleteEntry).toHaveBeenCalled();
  });

  describe('wiring: real SlotDeliveryService + real DiscordResponseSender', () => {
    it('wiring: a mid-stream send failure persists the delivered chunk via persistPartialDelivery, through the real chain', async () => {
      const mockWebhookManager = {
        sendAsPersonality: vi
          .fn()
          .mockResolvedValueOnce({ id: 'id-1' })
          .mockRejectedValueOnce(new Error('webhook 500')),
      };
      const realSender = new DiscordResponseSender(mockWebhookManager as unknown as WebhookManager);
      const realPersistence = { saveAssistantMessage: vi.fn().mockResolvedValue(undefined) };
      const realSlotDelivery = new SlotDeliveryService({
        responseSender: realSender,
        persistence: realPersistence as unknown as ConversationPersistence,
      });

      const channel = Object.create(TextChannel.prototype);
      channel.id = 'channel-wire-1';

      // Word-based, no punctuation: the REAL splitMessage word-wraps this into
      // exactly 2 chunks under the 2000-char cap.
      const content = 'word '.repeat(450).trim();
      const entry = buildEntry({
        channel: channel as unknown as TypingChannel,
        guildId: 'guild-wire-1',
        slots: [
          buildSlot('Alice', {
            slotIndex: 0,
            jobId: 'job-Alice',
            result: { requestId: 'req-Alice', success: true, content } as LLMGenerationResult,
          }),
        ],
      });

      const wiringDeps: DeliveryFlowDeps = {
        slotDelivery: realSlotDelivery,
        persistence: persistence as unknown as DeliveryFlowDeps['persistence'],
      };

      await deliverGroup(entry, wiringDeps);

      expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledTimes(2);
      expect(realPersistence.saveAssistantMessage).toHaveBeenCalledTimes(1);
      expect(realPersistence.saveAssistantMessage).toHaveBeenCalledWith(
        expect.objectContaining({ chunkMessageIds: ['id-1'] })
      );
    });

    it('wiring: deliverGroup over two slots with the same preset notice shows the notice on exactly one message', async () => {
      const NOTICE_ID = '11111111-1111-4111-8111-111111111111';
      let msgSeq = 0;
      const mockWebhookManager = {
        sendAsPersonality: vi.fn().mockImplementation(async () => {
          msgSeq += 1;
          return { id: `wire-msg-${msgSeq}` };
        }),
      };
      const realSender = new DiscordResponseSender(mockWebhookManager as unknown as WebhookManager);
      const realPersistence = { saveAssistantMessage: vi.fn().mockResolvedValue(undefined) };
      const realSlotDelivery = new SlotDeliveryService({
        responseSender: realSender,
        persistence: realPersistence as unknown as ConversationPersistence,
      });

      const channel = Object.create(TextChannel.prototype);
      channel.id = 'channel-wire-pn';

      const sharedNoticeMetadata = {
        modelUsed: 'test-model',
        presetNotices: [{ presetName: 'Shared Preset', changeKind: 'updated' as const }],
        presetNoticeIds: [NOTICE_ID],
      };

      const entry = buildEntry({
        channel: channel as unknown as TypingChannel,
        guildId: 'guild-wire-pn',
        slots: [
          buildSlot('Alice', {
            slotIndex: 0,
            jobId: 'job-Alice',
            result: {
              requestId: 'req-Alice',
              success: true,
              content: 'Hello from Alice',
              metadata: sharedNoticeMetadata,
            } as LLMGenerationResult,
          }),
          buildSlot('Bob', {
            slotIndex: 1,
            jobId: 'job-Bob',
            result: {
              requestId: 'req-Bob',
              success: true,
              content: 'Hello from Bob',
              metadata: sharedNoticeMetadata,
            } as LLMGenerationResult,
          }),
        ],
      });

      const wiringDeps: DeliveryFlowDeps = {
        slotDelivery: realSlotDelivery,
        persistence: persistence as unknown as DeliveryFlowDeps['persistence'],
      };

      await deliverGroup(entry, wiringDeps);

      expect(mockWebhookManager.sendAsPersonality).toHaveBeenCalledTimes(2);
      const sentContents = mockWebhookManager.sendAsPersonality.mock.calls.map(
        call => call[2] as string
      );
      const withNotice = sentContents.filter(text =>
        text.includes('Preset Shared Preset was updated')
      );
      expect(withNotice).toHaveLength(1);
      expect(mockReportPresetNoticesShown).toHaveBeenCalledTimes(1);
      expect(mockReportPresetNoticesShown).toHaveBeenCalledWith([NOTICE_ID]);
    });
  });
});

describe('degradeAndDeliverEarlySlots', () => {
  let slotDelivery: {
    deliverSuccess: ReturnType<typeof vi.fn>;
    deliverError: ReturnType<typeof vi.fn>;
    persistPartialDelivery: ReturnType<typeof vi.fn>;
  };
  let persistence: { markSlotDelivered: ReturnType<typeof vi.fn> };
  let deps: DeliveryFlowDeps;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(confirmDelivery).mockResolvedValue(undefined);
    slotDelivery = {
      deliverSuccess: vi.fn().mockResolvedValue({ chunkMessageIds: ['m1'] }),
      deliverError: vi.fn().mockResolvedValue(true),
      persistPartialDelivery: vi.fn().mockResolvedValue(undefined),
    };
    persistence = { markSlotDelivered: vi.fn().mockResolvedValue(undefined) };
    deps = {
      slotDelivery: slotDelivery as unknown as DeliveryFlowDeps['slotDelivery'],
      persistence: persistence as unknown as DeliveryFlowDeps['persistence'],
    };
  });

  /** Ordering service whose handleResult runs the delivery callback at once. */
  function orderingThatDelivers(failFirstWith?: Error) {
    let calls = 0;
    return {
      registerJob: vi.fn(),
      handleResult: vi.fn(
        async (
          _channelId: string,
          jobId: string,
          result: LLMGenerationResult,
          _time: Date,
          deliverFn: (jobId: string, result: LLMGenerationResult) => Promise<void>
        ) => {
          calls += 1;
          if (failFirstWith !== undefined && calls === 1) {
            throw failFirstWith;
          }
          await deliverFn(jobId, result);
        }
      ),
    };
  }

  function degradeOpts(
    entry: RuntimeEntry,
    orderingService: ReturnType<typeof orderingThatDelivers>
  ): Parameters<typeof degradeAndDeliverEarlySlots>[0] {
    return {
      entry,
      assembling: { submittedJobIds: new Set(), earlyResults: new Map() },
      userMessageTime: new Date('2026-05-15T10:00:00Z'),
      err: new Error('putEntry failed'),
      entries: new Map(),
      jobToGroup: new Map(),
      orderingService,
      holdRegistry: { releaseEntrySlots: vi.fn().mockResolvedValue(undefined) },
      deps,
    };
  }

  it('confirms an early slot exactly once after it is sent, and not one whose send throws', async () => {
    slotDelivery.deliverSuccess
      .mockResolvedValueOnce({ chunkMessageIds: ['m-a'] })
      .mockRejectedValueOnce(new Error('send boom'));
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await degradeAndDeliverEarlySlots(degradeOpts(entry, orderingThatDelivers()));

    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Alice');
    expect(vi.mocked(confirmDelivery)).not.toHaveBeenCalledWith('job-Bob');
  });

  it('skips a still-pending slot: no delivery and no confirm for it', async () => {
    const entry = buildEntry({
      slots: [buildSlot('Alice', { jobId: 'job-Alice', status: 'pending', result: undefined })],
    });

    await degradeAndDeliverEarlySlots(degradeOpts(entry, orderingThatDelivers()));

    expect(slotDelivery.deliverSuccess).not.toHaveBeenCalled();
    expect(vi.mocked(confirmDelivery)).not.toHaveBeenCalled();
  });

  it('contains a per-slot ordering failure and still delivers and confirms the next slot', async () => {
    const entry = buildEntry({
      slots: [
        buildSlot('Alice', { jobId: 'job-Alice' }),
        buildSlot('Bob', { slotIndex: 1, jobId: 'job-Bob' }),
      ],
    });

    await degradeAndDeliverEarlySlots(
      degradeOpts(entry, orderingThatDelivers(new Error('ordering boom')))
    );

    // Alice's ordering call threw before her delivery ran: not sent, not confirmed.
    expect(slotDelivery.deliverSuccess).toHaveBeenCalledOnce();
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledOnce();
    expect(vi.mocked(confirmDelivery)).toHaveBeenCalledWith('job-Bob');
  });
});

describe('deliverErroredOutcomes', () => {
  it('contains a rejecting delivery — the sibling character still speaks', async () => {
    // The allSettled containment is the guarantee the coordinator's
    // fire-and-forget call relies on; pin it here rather than only in a
    // comment. deliverErrorNoPersist swallows internally today, but the
    // containment must hold even if it is ever refactored to throw.
    const deliverErrorNoPersist = vi
      .fn()
      .mockRejectedValueOnce(new Error('webhook send failed'))
      .mockResolvedValue(undefined);
    const deps = {
      slotDelivery: { deliverErrorNoPersist } as unknown as DeliveryFlowDeps['slotDelivery'],
    };
    const message = {
      id: 'msg-source',
      guildId: 'guild-1',
      client: { user: { id: 'bot-1' } },
    } as unknown as Message;
    const channel = { id: 'channel-1' } as unknown as TypingChannel;
    const spec = (name: string): LLMGenerationResult =>
      ({ requestId: `req-${name}`, success: false, error: 'boom' }) as LLMGenerationResult;

    await expect(
      deliverErroredOutcomes(
        { message, channel },
        [
          { personality: buildPersonality('Alice'), isAutoResponse: false, spec: spec('Alice') },
          { personality: buildPersonality('Bob'), isAutoResponse: false, spec: spec('Bob') },
        ],
        deps
      )
    ).resolves.toBeUndefined();

    // Both were attempted — Alice's rejection did not drop Bob's delivery.
    expect(deliverErrorNoPersist).toHaveBeenCalledTimes(2);
    const deliveredIds = deliverErrorNoPersist.mock.calls.map(
      c => (c[2] as { personality: { id: string } }).personality.id
    );
    expect(deliveredIds).toEqual(['id-alice', 'id-bob']);
  });

  it('reports each errored outcome to the error channel with its category and requestId', async () => {
    const deliverErrorNoPersist = vi.fn().mockResolvedValue(undefined);
    const deps = {
      slotDelivery: { deliverErrorNoPersist } as unknown as DeliveryFlowDeps['slotDelivery'],
    };
    const message = {
      id: 'msg-source',
      guildId: 'guild-1',
      client: { user: { id: 'bot-1' } },
    } as unknown as Message;
    const channel = { id: 'channel-1' } as unknown as TypingChannel;
    const spec = {
      requestId: 'req-Alice',
      success: false,
      error: 'submit blew up',
      errorInfo: { category: 'api_error' },
    } as unknown as LLMGenerationResult;

    await deliverErroredOutcomes(
      { message, channel },
      [{ personality: buildPersonality('Alice'), isAutoResponse: false, spec }],
      deps
    );

    expect(vi.mocked(reportJobError)).toHaveBeenCalledWith(spec, 'Alice');
  });
});

describe('deliverAllFailedNotice', () => {
  it('stays silent when suppression is requested (no notice reply)', async () => {
    const deliverErrorNoPersist = vi.fn().mockResolvedValue(undefined);
    const deps = {
      slotDelivery: { deliverErrorNoPersist } as unknown as DeliveryFlowDeps['slotDelivery'],
    };
    const message = {
      id: 'msg-source',
      reply: vi.fn(),
    } as unknown as Message;
    const channel = { id: 'channel-1' } as unknown as TypingChannel;

    await deliverAllFailedNotice({ message, channel }, [], deps, true);

    // Suppression holds at the function's own seam: no notice, no delivery.
    expect(message.reply).not.toHaveBeenCalled();
    expect(deliverErrorNoPersist).not.toHaveBeenCalled();
  });

  it('still delivers an errored sibling even when suppression is requested', async () => {
    // Suppression is notice-only: errored outcomes route before the guard,
    // so requesting suppression cannot silence an errored character's
    // in-character delivery.
    const deliverErrorNoPersist = vi.fn().mockResolvedValue(undefined);
    const deps = {
      slotDelivery: { deliverErrorNoPersist } as unknown as DeliveryFlowDeps['slotDelivery'],
    };
    // guildId + client.user are read by deliverErroredOutcomes' error context;
    // allSettled would swallow a fixture missing them as a silent no-delivery.
    const message = {
      id: 'msg-source',
      guildId: 'guild-1',
      client: { user: { id: 'client-1' } },
      reply: vi.fn(),
    } as unknown as Message;
    const channel = { id: 'channel-1' } as unknown as TypingChannel;
    const outcome: ErroredSlotOutcome = {
      personality: buildPersonality('Alice'),
      isAutoResponse: false,
      spec: {
        requestId: 'req-Alice',
        success: false,
        error: 'boom',
      } as LLMGenerationResult,
    };

    await deliverAllFailedNotice({ message, channel }, [outcome], deps, true);

    expect(deliverErrorNoPersist).toHaveBeenCalledTimes(1);
    const deliveredIds = deliverErrorNoPersist.mock.calls.map(
      c => (c[2] as { personality: { id: string } }).personality.id
    );
    expect(deliveredIds).toEqual(['id-alice']);
    // No notice either — the errored route returns before the notice path.
    expect(message.reply).not.toHaveBeenCalled();
  });

  it('sends the generic notice when suppression is not requested', async () => {
    // The positive half of the suppression seam: flag false + no errored
    // outcomes → the notice IS delivered. A regression to always-suppress
    // would leave every all-denied batch silently unanswered.
    const deliverErrorNoPersist = vi.fn().mockResolvedValue(undefined);
    const deps = {
      slotDelivery: { deliverErrorNoPersist } as unknown as DeliveryFlowDeps['slotDelivery'],
    };
    // Same enriched fixture as the errored test above (guildId + client.user).
    const message = {
      id: 'msg-source',
      guildId: 'guild-1',
      client: { user: { id: 'client-1' } },
      reply: vi.fn(),
    } as unknown as Message;
    const channel = { id: 'channel-1' } as unknown as TypingChannel;

    await deliverAllFailedNotice({ message, channel }, [], deps, false);

    expect(message.reply).toHaveBeenCalledWith(
      expect.stringContaining('None of the tagged characters are currently available')
    );
    expect(deliverErrorNoPersist).not.toHaveBeenCalled();
  });
});

describe('handleAllSlotsUnavailable', () => {
  const channel = { id: 'channel-1' } as unknown as TypingChannel;

  function buildSourceMessage(): Message {
    return {
      id: 'msg-source',
      guildId: 'guild-1',
      client: { user: { id: 'client-1' } },
      reply: vi.fn(),
    } as unknown as Message;
  }

  it('stays silent when every slot was a silent denial (suppression computed from the submissions)', async () => {
    const deliverErrorNoPersist = vi.fn().mockResolvedValue(undefined);
    const message = buildSourceMessage();
    const silentDenial = {
      kind: 'denied',
      silent: true,
      personality: buildPersonality('Alice'),
    } as unknown as SlotOutcome;

    await handleAllSlotsUnavailable({ message, channel }, [silentDenial], [], {
      slotDelivery: { deliverErrorNoPersist } as unknown as DeliveryFlowDeps['slotDelivery'],
    });

    // The suppression decision is made from the submissions, so no notice posts.
    expect(message.reply).not.toHaveBeenCalled();
    expect(deliverErrorNoPersist).not.toHaveBeenCalled();
  });

  it('routes errored outcomes to their in-character delivery instead of the notice', async () => {
    const deliverErrorNoPersist = vi.fn().mockResolvedValue(undefined);
    const message = buildSourceMessage();
    const erroredOutcome: ErroredSlotOutcome = {
      personality: buildPersonality('Alice'),
      isAutoResponse: false,
      spec: { requestId: 'req-Alice', success: false, error: 'boom' } as LLMGenerationResult,
    };

    await handleAllSlotsUnavailable({ message, channel }, [], [erroredOutcome], {
      slotDelivery: { deliverErrorNoPersist } as unknown as DeliveryFlowDeps['slotDelivery'],
    });

    expect(deliverErrorNoPersist).toHaveBeenCalledTimes(1);
    expect(message.reply).not.toHaveBeenCalled();
  });
});
