/**
 * Orphaned Job Notifier
 *
 * Handles a single-personality job (message or slash turn) that reached the
 * tracker's orphan sweep without a result, so the user is told instead of the
 * reply vanishing. Routing mirrors `JobFailureListener`'s single-tag path:
 * through the ordering service, into `MessageHandler.handleJobResult`.
 * Multi-tag slots are not routed here: the tracker releases `sweepSilently`
 * slots without calling its handler (pinned in JobTracker.test.ts). That the
 * coordinator's safety timeout covers them is not verified here.
 */

import type { Queue } from 'bullmq';
import { ApiErrorCategory, ApiErrorType } from '@tzurot/common-types/constants/error';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { requestIdFromLlmJobId } from '@tzurot/common-types/utils/llmJobId';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { MessageHandler } from '../handlers/MessageHandler.js';
import { confirmDelivery } from '../utils/gatewayServiceCalls.js';
import { deliverJobResult } from './deliverJobResult.js';
import type { JobTracker, PersistableJobContext } from './JobTracker.js';
import { buildSyntheticErrorResult } from './multiTagCoordinatorHelpers.js';
import type { MultiTagPersistence, SyntheticTimeoutContext } from './MultiTagPersistence.js';
import { pollPriorJobState, synthesizeFailureResult } from './multiTagRecoveryHelpers.js';
import type { ResponseOrderingService } from './ResponseOrderingService.js';

const logger = createLogger('OrphanedJobNotifier');

export interface OrphanedJobNotifierDeps {
  jobTracker: JobTracker;
  orderingService: ResponseOrderingService;
  messageHandler: MessageHandler;
  /** The queue AI jobs run on, polled for the job's state. */
  queue: Queue;
  persistence: Pick<MultiTagPersistence, 'markSyntheticTimeout' | 'clearSyntheticTimeout'>;
}

/** What a late real result needs to be delivered after the timeout notice. */
function toMarker(context: PersistableJobContext): SyntheticTimeoutContext {
  return {
    channelId: context.channel.id,
    guildId: context.guildId,
    clientId: context.clientId,
    personalitySlug: context.personality.slug,
    recipientUserId: context.kind === 'message' ? context.message.author.id : context.userId,
    isAutoResponse: context.kind === 'message' && context.isAutoResponse === true,
  };
}

export class OrphanedJobNotifier {
  constructor(private readonly deps: OrphanedJobNotifierDeps) {}

  /**
   * Resolve one swept job. The caller keeps the slot tracked, because
   * `handleJobResult` finds the job through it and releases it on delivery
   * (pinned by the real-chain cases in OrphanedJobNotifier.test.ts).
   * Rejections propagate (pinned by the ordering-failure case there) so the
   * tracker can release the slot (pinned in JobTracker.test.ts).
   */
  async handle(jobId: string): Promise<void> {
    const context = this.deps.jobTracker.getContext(jobId);
    if (context === null || context.kind === 'reroll') {
      return;
    }

    const state = await pollPriorJobState(this.deps.queue, jobId);
    // The real result may have landed while the poll was in flight (pinned by
    // the lands-while-polling cases in OrphanedJobNotifier.test.ts), or be
    // waiting in the ordering buffer (pinned by the already-buffered cases there).
    if (this.isAnswered(context, jobId)) {
      return;
    }
    logger.info(
      {
        jobId,
        channelId: context.channel.id,
        state: state.kind,
        sinceUserMessageMs: Date.now() - context.userMessageTime.getTime(),
      },
      'Resolving a job that never delivered'
    );

    if (state.kind === 'completed') {
      await this.routeRealResult(context, jobId, state.result);
      return;
    }
    if (state.kind === 'failed') {
      await this.routeSynthetic(
        context,
        jobId,
        synthesizeFailureResult({ jobId }, state.failedReason)
      );
      return;
    }

    // `inFlight` or `unrecoverable`: neither rules out a real result still
    // arriving, so the marker is written for late delivery (pinned by the
    // late-follow-up chain case in OrphanedJobNotifier.test.ts).
    await this.deps.persistence.markSyntheticTimeout(jobId, toMarker(context));
    if (this.isAnswered(context, jobId)) {
      await this.deps.persistence.clearSyntheticTimeout(jobId);
      return;
    }
    await this.routeSynthetic(
      context,
      jobId,
      buildSyntheticErrorResult(context.personality, {
        requestId: requestIdFromLlmJobId(jobId),
        category: ApiErrorCategory.TIMEOUT,
        type: ApiErrorType.TRANSIENT,
        technicalMessage: 'Response timed out',
      })
    );
  }

  /**
   * Whether a result was already delivered (the tracker no longer holds the
   * job), or is buffered in the ordering service and will be. A real result
   * that `ResultsListener` has read but the ordering service has not buffered
   * yet is neither, so this reports the job as unanswered in that window.
   */
  private isAnswered(context: PersistableJobContext, jobId: string): boolean {
    return (
      !this.deps.jobTracker.isTracking(jobId) ||
      this.deps.orderingService.isBuffered(context.channel.id, jobId)
    );
  }

  private async routeRealResult(
    context: PersistableJobContext,
    jobId: string,
    result: LLMGenerationResult
  ): Promise<void> {
    await this.deps.orderingService.handleResult(
      context.channel.id,
      jobId,
      result,
      context.userMessageTime,
      async (jId, res) => {
        await deliverJobResult(
          {
            handleJobResult: (id, r) => this.deps.messageHandler.handleJobResult(id, r),
            confirmDelivery,
          },
          jId,
          res
        );
      }
    );
  }

  /**
   * Route without confirming delivery (pinned by the marker cases in
   * OrphanedJobNotifier.test.ts). Assumes a synthetic result has no gateway
   * row to confirm; not verified here.
   */
  private async routeSynthetic(
    context: PersistableJobContext,
    jobId: string,
    result: LLMGenerationResult
  ): Promise<void> {
    await this.deps.orderingService.handleResult(
      context.channel.id,
      jobId,
      result,
      context.userMessageTime,
      async (jId, res) => {
        await this.deps.messageHandler.handleJobResult(jId, res);
      }
    );
  }
}
