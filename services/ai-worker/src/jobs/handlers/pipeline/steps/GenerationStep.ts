/**
 * Generation Step
 *
 * Generates AI response using the RAG service with all prepared context.
 */

import { type AIProvider } from '@tzurot/common-types/constants/ai';
import {
  ApiErrorCategory,
  ApiErrorType,
  generateErrorReferenceId,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type MessageContent } from '@tzurot/common-types/types/ai';
import {
  type LoadedPersonality,
  type RerollContext,
} from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { payerIdOf } from '@tzurot/common-types/utils/payerId';
import { type FreeTierRequestQuota } from '../../../../services/FreeTierRequestQuota.js';
import { createDiagnosticCollectorForRequest } from '../../../../services/diagnostics/personalityOwnerResolver.js';
import type { ConversationalRAGService } from '../../../../services/ConversationalRAGService.js';
import type {
  ConversationContext,
  SkippedDeferredMemoryData,
} from '../../../../services/ConversationalRAGTypes.js';
import type { StoredInteractionIds } from '../../../../services/LongTermMemoryService.js';
import type { IPipelineStep, GenerationContext } from '../types.js';
import { type EmbeddingServiceInterface } from '../../../../utils/duplicateDetection.js';
import { routesAttemptedByPrimary, runWithAutoPromotionFallback } from './autoPromotionFallback.js';
import {
  composeQuotaFallbackInfo,
  runWithQuotaFallback,
  type QuotaFallbackDeps,
} from './quotaFallbackRunner.js';
import { composeGenerationFailureResult } from './generationFailureResult.js';
import { validatePrerequisites, enforceGuestFreeTierQuota } from './generationStepValidation.js';
import { generateWithDuplicateRetry } from './duplicateRetry.js';
import { piggybackFields } from './guestModeOverrides.js';
import { logDuplicateDetectionSetup } from './duplicateDetectionDiagnostics.js';
import { getRecentAssistantMessages } from '../../../../utils/conversationHistoryUtils.js';
import { storeDiagnosticLog } from './diagnosticStorage.js';
import { buildConversationContext } from './conversationContextBuilder.js';
import { stampLlmDeadline } from './llmBudget.js';

const logger = createLogger('GenerationStep');

/**
 * The configured (or auto-promoted) provider a SERVED fallback swap routed
 * away from, or `undefined` when no route change occurred.
 *
 * Equal providers (a BYOK request rescued onto the system key on the SAME
 * platform) are not a route change and stay undefined — the model line
 * already carries that swap, since the runner returns `quotaFallback`
 * alongside the effective provider on exactly those paths (see
 * quotaFallbackRunner). Pinned by the served-swap cases in
 * GenerationStep.test.ts.
 *
 * Module-level rather than inline so its branches do not count against
 * `process`'s complexity ceiling.
 */
function deriveFallbackFromProvider(
  configuredProvider: AIProvider | undefined,
  effectiveProviderUsed: AIProvider | undefined
): AIProvider | undefined {
  return effectiveProviderUsed !== undefined && effectiveProviderUsed !== configuredProvider
    ? configuredProvider
    : undefined;
}

/**
 * Store per-skipped-author deferred memory interactions for coalesced activation
 * triggers. Each interaction is independently guarded so one failure logs and
 * does not abort remaining skipped interactions or fail the generation job.
 */
async function storeSkippedDeferredMemories(
  ragService: ConversationalRAGService,
  personality: LoadedPersonality,
  conversationContext: ConversationContext,
  skippedDeferredMemories: SkippedDeferredMemoryData[] | undefined,
  jobId: string | undefined
): Promise<StoredInteractionIds[]> {
  const stored: StoredInteractionIds[] = [];
  if (skippedDeferredMemories === undefined || skippedDeferredMemories.length === 0) {
    return stored;
  }
  for (const item of skippedDeferredMemories) {
    try {
      // Only `userId` and `triggerMessageId` are author-scoped overrides on the
      // spread context (the skipped author's `personaId` lives on `item.deferredData`);
      // the remaining `conversationContext` fields are conversation-scoped.
      const ids = await ragService.storeDeferredMemory(
        personality,
        {
          ...conversationContext,
          userId: item.authorId,
          triggerMessageId: item.messageId,
        },
        item.deferredData
      );
      if (ids !== null) {
        stored.push(ids);
      }
    } catch (error) {
      logger.error(
        {
          jobId,
          err: error,
          skippedMessageId: item.messageId,
          skippedAuthorId: item.authorId,
        },
        'Failed to store skipped-author deferred memory - continuing with remaining interactions'
      );
    }
  }
  return stored;
}

/**
 * Store the reply's own deferred memory (skipped for incognito). A storage
 * failure is logged, never thrown: the user already has a validated response.
 */
async function storeMainDeferredMemory(
  ragService: ConversationalRAGService,
  personality: LoadedPersonality,
  conversationContext: ConversationContext,
  response: {
    deferredMemoryData?: Parameters<ConversationalRAGService['storeDeferredMemory']>[2];
    incognitoModeActive?: boolean;
  },
  jobId: string | undefined
): Promise<StoredInteractionIds | null> {
  if (response.deferredMemoryData === undefined || response.incognitoModeActive === true) {
    return null;
  }
  try {
    return await ragService.storeDeferredMemory(
      personality,
      conversationContext,
      response.deferredMemoryData
    );
  } catch (error) {
    logger.error(
      { jobId, err: error },
      'Failed to store deferred memory - continuing without memory storage'
    );
    return null;
  }
}

/**
 * Every memory/pending id this job wrote, plus the ids a retry of a listed
 * pending row would write, for the reroll abort path. Reported only for a
 * reroll job (`context.reroll`): ordinary jobs carry no such field.
 */
function buildRerollMemory(
  reroll: RerollContext | undefined,
  stored: (StoredInteractionIds | null)[]
): { rowId: string; attemptId: string; memoryIds: string[]; pendingIds: string[] } | undefined {
  if (reroll === undefined) {
    return undefined;
  }
  const present = stored.filter((s): s is StoredInteractionIds => s !== null);
  return {
    rowId: reroll.rowId,
    attemptId: reroll.attemptId,
    memoryIds: present.flatMap(s => s.memoryIds),
    pendingIds: present.flatMap(s => s.pendingIds),
  };
}

export class GenerationStep implements IPipelineStep {
  private readonly freeTierQuota: FreeTierRequestQuota | undefined;
  private readonly onZaiFreeTierFailure: ((error: unknown) => Promise<void>) | undefined;
  readonly name = 'Generation';

  constructor(
    private readonly ragService: ConversationalRAGService,
    private readonly prisma: PrismaClient,
    private readonly embeddingService?: EmbeddingServiceInterface,
    private readonly quotaFallbackDeps?: QuotaFallbackDeps,
    /** Quota-adjacent extras, bundled to keep the DI surface at five params. */
    extras?: {
      freeTierQuota?: FreeTierRequestQuota;
      /** Reacts to z.ai free-tier failures (window-exhausted cooldown, account
       * kill switch) — the errors are visible only inside the fallback runner. */
      onZaiFreeTierFailure?: (error: unknown) => Promise<void>;
    }
  ) {
    this.freeTierQuota = extras?.freeTierQuota;
    this.onZaiFreeTierFailure = extras?.onZaiFreeTierFailure;
  }

  // eslint-disable-next-line max-lines-per-function -- Pipeline step with diagnostic logging and error handling
  async process(context: GenerationContext): Promise<GenerationContext> {
    const { job, startTime, preprocessing } = context;
    const { requestId, personality, message, context: jobContext } = job.data;

    // The `asserts` annotation on validatePrerequisites narrows `context` to
    // ReadyGenerationContext for the rest of this scope, so config/auth/
    // preparedContext are typed as non-undefined without a redundant guard.
    validatePrerequisites(context);
    const { config, auth, preparedContext } = context;
    const { effectivePersonality, configSource } = config;
    const { apiKey, provider, isGuestMode, keyProvenance, effectiveTier } = auth;
    // A demoted standard-arm request (effectiveTier 'free' while the user's own
    // key carries the call: system key unresolved, D10 skip, or the low-credit
    // proactive retarget returning null) still charges the shared free-tier
    // fair-share pool here. Deliberate conservative metering; gating on billing
    // identity instead is TASK-1580.
    const isFreeTier = effectiveTier === 'free';

    // One job-wide LLM budget, spanning every fallback hop (primary, swap,
    // retarget, floor). Ends before bot-client's coordinator flush.
    context.llmDeadline = stampLlmDeadline();

    logger.info(
      {
        jobId: job.id,
        hasReferencedMessages: !!jobContext.referencedMessages,
        referencedMessagesCount: jobContext.referencedMessages?.length ?? 0,
      },
      'Processing with context'
    );

    const diagnosticCollector = await createDiagnosticCollectorForRequest({
      prisma: this.prisma,
      requestId,
      triggerMessageId: jobContext.triggerMessageId,
      userId: jobContext.userId,
      serverId: jobContext.serverId,
      channelId: jobContext.channelId,
      personalityId: effectivePersonality.id,
      personalityName: effectivePersonality.name,
      personalityOwnerInternalId: effectivePersonality.ownerId,
      turnMode: jobContext.turnMode,
    });
    // Stash on context so downstream pipeline stages can append data
    // before the orchestrator stores the final diagnostic log.
    context.diagnosticCollector = diagnosticCollector;

    try {
      // Fair-share pre-flight for the SHARED free key (free-tier routes only). Throws the
      // FREE_TIER_QUOTA sentinel on over-share → the catch renders it
      // in-character with a bring-your-own-key CTA.
      await enforceGuestFreeTierQuota(
        this.freeTierQuota,
        isFreeTier,
        payerIdOf(jobContext),
        requestId,
        provider
      );

      // Build conversation context once (reused for retry if needed)
      const conversationContext = buildConversationContext(
        jobContext,
        preparedContext,
        preprocessing,
        requestId
      );

      // Get recent assistant messages for cross-turn duplicate detection
      // Checks up to 5 previous messages to catch duplicates of older responses
      const recentAssistantMessages = getRecentAssistantMessages(
        preparedContext.rawConversationHistory
      );

      // Log diagnostic info for duplicate detection setup
      logDuplicateDetectionSetup({
        jobId: job.id,
        rawConversationHistory: preparedContext.rawConversationHistory,
        recentAssistantMessages,
      });

      // Generate response with automatic retry on empty content and cross-turn duplication.
      // Two one-shot fallback layers wrap the attempt, innermost first:
      // - `runWithAutoPromotionFallback`: when ProviderRouter auto-promoted the request
      //   to z.ai-direct, a failure retries once via the pre-computed OpenRouter route
      //   (catalog-drift defense).
      // - `runWithQuotaFallback`: a quota-class failure (QUOTA_EXCEEDED /
      //   CREDIT_EXHAUSTION) retargets once to the tier-aware admin default. Its retry
      //   deliberately bypasses the auto-promotion wrapper — that wrapper's fallback
      //   route belongs to the PRIMARY model.
      const attemptOpts = {
        personality: effectivePersonality,
        message: message as MessageContent,
        conversationContext,
        recentAssistantMessages,
        apiKey,
        sttDispatch: auth.sttDispatch,
        isGuestMode,
        keyProvenance,
        effectiveTier,
        providerRoutingOptOut: auth.providerRoutingOptOut,
        jobId: job.id,
        diagnosticCollector,
        configOverrides: context.configOverrides,
        // Primary attempt routes to the resolved provider; the fallback
        // wrapper overrides this to OpenRouter if it swaps to the fallback.
        effectiveProvider: provider,
        // Set only when AuthStep demoted a doomed promoted route. Keeps the
        // reactive retarget reachable when the demoted route fails for a reason
        // that does not classify as quota — the staggered-model-release 400.
        inheritedQuotaCategory: auth.inheritedQuotaCategory,
        // Job-wide LLM budget deadline — pre-hop checks and the invoke retry
        // clamp read it.
        llmDeadline: context.llmDeadline,
      };
      const autoPromotionRoute = auth.wasAutoPromoted === true ? auth.fallback : undefined;
      const {
        response,
        duplicateRetries,
        emptyRetries,
        echoRetries,
        leakedThinkingRetries,
        effectiveProviderUsed,
        effectiveIsGuestMode,
        quotaFallback: reactiveQuotaFallback,
        autoPromotionFallback,
      } = await runWithQuotaFallback({
        primary: () =>
          runWithAutoPromotionFallback(
            opts => generateWithDuplicateRetry(this.ragService, this.embeddingService, opts),
            attemptOpts,
            autoPromotionRoute
          ),
        retry: opts => generateWithDuplicateRetry(this.ragService, this.embeddingService, opts),
        opts: attemptOpts,
        // The reactive retarget must not re-run a route the primary already tried.
        attemptedRoutes: routesAttemptedByPrimary(attemptOpts, autoPromotionRoute),
        userId: payerIdOf(jobContext),
        deps: this.quotaFallbackDeps,
        freeTierQuota: this.freeTierQuota,
        requestId,
        onZaiFreeTierFailure: this.onZaiFreeTierFailure,
      });
      // Three announce sources, pairwise-exclusive with the swap: the proactive
      // demotion clears `auth.fallback` (so no swap can fire), and a quota
      // retarget only fires when the whole primary FAILED (so a swap that
      // served can't coexist with it). The swap breadcrumb is therefore a
      // fallback of the existing composition, never a conflict.
      const quotaFallbackInfo =
        composeQuotaFallbackInfo(reactiveQuotaFallback, auth.quotaFallback) ??
        autoPromotionFallback;
      const effectiveFallthrough =
        reactiveQuotaFallback === undefined ? auth.fallthroughTriggered : undefined;

      const fallbackFromProvider = deriveFallbackFromProvider(provider, effectiveProviderUsed);

      // The provider that SERVED this call: the fallback route when a swap
      // served it, else the auth-resolved one. The usage row (via
      // metadata.providerUsed) and the diagnostic row both record this value.
      const servedProvider = effectiveProviderUsed ?? provider;

      const processingTimeMs = Date.now() - startTime;
      logger.info(
        {
          jobId: job.id,
          processingTimeMs,
          duplicateRetries,
          emptyRetries,
          echoRetries,
          leakedThinkingRetries,
        },
        'Generation completed'
      );

      // Final check for empty content (fallback after retry loop exhausted)
      // This handles the case where all retries still produced empty responses
      if (response.content.length === 0) {
        const emptyErrorMessage = 'LLM returned empty response after all retry attempts';
        const emptyReferenceId = generateErrorReferenceId();

        logger.warn(
          {
            jobId: job.id,
            hasThinking: response.thinkingContent !== undefined,
            thinkingLength: response.thinkingContent?.length ?? 0,
            emptyRetries,
          },
          'All retry attempts produced empty content'
        );

        // Record error for diagnostic flight recorder
        diagnosticCollector.recordError({
          message: emptyErrorMessage,
          category: ApiErrorCategory.EMPTY_RESPONSE,
          referenceId: emptyReferenceId,
          failedAtStage: 'GenerationStep (empty after retries)',
        });

        // Store diagnostic data for failures (fire-and-forget)
        storeDiagnosticLog(
          this.prisma,
          diagnosticCollector,
          response.modelUsed ?? 'unknown',
          servedProvider ?? 'unknown'
        );

        return {
          ...context,
          result: {
            requestId,
            success: false,
            error: emptyErrorMessage,
            personalityErrorMessage: personality.errorMessage,
            errorInfo: {
              type: ApiErrorType.TRANSIENT,
              category: ApiErrorCategory.EMPTY_RESPONSE,
              userMessage: USER_ERROR_MESSAGES[ApiErrorCategory.EMPTY_RESPONSE],
              technicalMessage: emptyErrorMessage,
              referenceId: emptyReferenceId,
              shouldRetry: false, // Already retried with escalated params - model consistently produces empty
            },
            metadata: {
              processingTimeMs,
              modelUsed: response.modelUsed,
              providerUsed: servedProvider,
              fallbackFromProvider,
              fallthroughTriggered: effectiveFallthrough,
              configSource,
              // Effective guest-mode after any mid-turn credential swap (a
              // credit-exhausted BYOK request retargeted onto the system key
              // ran with guest semantics) — mirrors providerUsed above; the
              // usage row's byok column derives from this.
              isGuestMode: effectiveIsGuestMode ?? isGuestMode,
              // Include thinking content so it can be shown even on failure
              thinkingContent: response.thinkingContent,
              footerStyle: context.configOverrides?.footerStyle,
              // A retarget may have fired even though the new model then
              // produced only empty responses — the swap still happened and
              // must still be announced (never silent).
              quotaFallback: quotaFallbackInfo,
              ...piggybackFields(auth),
            },
          },
        };
      }

      // Success-path diagnostic store happens in LLMGenerationHandler
      // (post-pipeline). Error-path stores remain inline above.

      // Memory storage sits BELOW the exhausted-empty early return: an
      // exhausted run has no AI reply to bind memories to, so storing here
      // would write LTM rows whose response side is empty. Store memory ONCE
      // after retry loop completes with a valid response. This prevents
      // duplicate memories when retries occur (the fix for the "swiss cheese"
      // duplicate memory bug - see memory:cleanup command). Wrapped in
      // try-catch: memory storage failure shouldn't fail the job since the
      // user already has their validated response.
      const mainStored = await storeMainDeferredMemory(
        this.ragService,
        effectivePersonality,
        conversationContext,
        response,
        job.id
      );

      const skippedStored = await storeSkippedDeferredMemories(
        this.ragService,
        effectivePersonality,
        conversationContext,
        response.skippedDeferredMemories,
        job.id
      );
      const rerollMemory = buildRerollMemory(jobContext.reroll, [mainStored, ...skippedStored]);

      return {
        ...context,
        result: {
          requestId,
          success: true,
          content: response.content,
          attachmentDescriptions: response.attachmentDescriptions,
          referencedMessagesDescriptions: response.referencedMessagesDescriptions,
          metadata: {
            retrievedMemories: response.retrievedMemories,
            tokensIn: response.tokensIn,
            tokensOut: response.tokensOut,
            cacheReadTokens: response.cacheReadTokens,
            cacheWriteTokens: response.cacheWriteTokens,
            processingTimeMs,
            modelUsed: response.modelUsed,
            routedModel: response.routedModel,
            // Effective provider after any auto-promotion fallback swap (OpenRouter
            // when the promoted z.ai call failed), so the footer links correctly.
            providerUsed: servedProvider,
            fallbackFromProvider,
            fallthroughTriggered: effectiveFallthrough,
            configSource,
            // Same mid-turn-swap correction as providerUsed: the usage row's
            // byok column derives from this, and the pre-retarget value would
            // record a system-key rescue as BYOK spend.
            isGuestMode: effectiveIsGuestMode ?? isGuestMode,
            crossTurnDuplicateDetected: duplicateRetries > 0,
            freshModeEnabled: response.freshModeEnabled,
            incognitoModeActive: response.incognitoModeActive,
            ...(response.incognitoKind !== undefined
              ? { incognitoKind: response.incognitoKind }
              : {}),
            ...(rerollMemory !== undefined ? { rerollMemory } : {}),
            thinkingContent: response.thinkingContent,
            footerStyle: context.configOverrides?.footerStyle,
            // Tier-aware quota retarget (proactive from AuthStep or reactive
            // from the wrapper above) — the footer announces it, never silent.
            quotaFallback: quotaFallbackInfo,
            ...piggybackFields(auth),
          },
        },
      };
    } catch (error) {
      // Classification, fallback-story folding, diagnostic recording, and the
      // failure-result shape all live in the composer (see its module doc).
      return composeGenerationFailureResult({
        error,
        context,
        prisma: this.prisma,
        diagnosticCollector,
        effectivePersonality,
        configSource,
        provider,
        isGuestMode,
        // The proactive swap (if any) took effect for this failed attempt —
        // effectivePersonality is already the fallback model, and the error
        // footer must explain why. A failed REACTIVE retarget is not carried
        // (no reply came from its target); its story rides the
        // fallback-failure summary the composer already folds in.
        quotaFallback: auth.quotaFallback,
        ...piggybackFields(auth),
      });
    }
  }
}
