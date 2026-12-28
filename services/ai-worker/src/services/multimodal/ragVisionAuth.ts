/**
 * RAG-path vision helpers: the vision auth inputs + history enrichment.
 *
 * Every vision call site in the RAG path (history enrichment, current-message
 * inline fallback, referenced-message attachments) takes the same auth INPUTS,
 * and each image walk (`describeImageWithFallback`) resolves its own key, model
 * and provider per tier from them. So a failed tier is retried down the
 * fallback chain, and nothing is resolved or metered for a turn with no image
 * to describe (pinned by `ConversationalRAGService.visionQuota.seam.test.ts`
 * and `ragVisionFallbackChain.seam.test.ts`).
 *
 * History and quoted images pass through {@link keepOffOwnPlan}; an image on
 * the current message may use the user's own z.ai coding plan.
 *
 * Without an `apiKeyResolver` (legacy/test callers) there is no bundle, and
 * each site passes the main key to the single-model describe instead.
 *
 * Extracted from `ConversationalRAGService` so the orchestration file stays under
 * the line cap and these branches are independently testable.
 */

import { type AIProvider } from '@tzurot/common-types/constants/ai';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type SttDispatch } from '@tzurot/common-types/types/sttProvider';
import { type ResolveVisionConfigOptions } from './visionAuthResolver.js';
import { processAttachments, deriveApiKeySource } from '../MultimodalProcessor.js';
import { enrichConversationHistory } from '../RAGUtils.js';
import { visionDescriptionCache } from '../../redis.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import type { ConversationContext } from '../ConversationalRAGTypes.js';

/** Inputs for {@link buildRagVisionAuth}. */
export interface BuildRagVisionAuthOptions {
  personality: LoadedPersonality;
  userId: string | undefined;
  isGuestMode: boolean;
  /** Main-model key (auth.apiKey) — drives the same-provider fast path only. */
  mainApiKey: string | undefined;
  /** Effective post-promotion provider (auth.provider). */
  mainProvider: AIProvider | undefined;
  /** Per-request idempotency anchor, forwarded to the vision auth bundle. */
  requestId?: string;
  /** Absent in legacy/test callers → no bundle. */
  apiKeyResolver?: ApiKeyResolver;
}

/** The vision auth inputs for one request, or `undefined` without a resolver. */
export function buildRagVisionAuth(
  opts: BuildRagVisionAuthOptions
): ResolveVisionConfigOptions | undefined {
  const { personality, userId, isGuestMode, mainApiKey, mainProvider, requestId, apiKeyResolver } =
    opts;
  return apiKeyResolver === undefined
    ? undefined
    : {
        personality,
        mainProvider,
        mainApiKey,
        isGuestMode,
        userId,
        requestId,
        apiKeyResolver,
      };
}

/**
 * The bundle for images that are not on the current message (history and quoted
 * images): their fallbacks stay off the user's own z.ai coding plan.
 */
export function keepOffOwnPlan(
  auth: ResolveVisionConfigOptions | undefined
): ResolveVisionConfigOptions | undefined {
  return auth === undefined ? undefined : { ...auth, ownPlanVision: 'blocked' };
}

/** Inputs for {@link enrichRagHistory}. */
export interface EnrichRagHistoryOptions {
  prisma: PrismaClient;
  context: ConversationContext;
  personality: LoadedPersonality;
  /** From {@link buildRagVisionAuth}. */
  visionAuth: ResolveVisionConfigOptions | undefined;
  isGuestMode: boolean;
  /** Main-model key, used only when there is no `visionAuth`. */
  userApiKey?: string;
  sttDispatch?: SttDispatch;
}

/**
 * Enrich conversation history with inline image descriptions + hydrated stored
 * references. Linked-message images are described here, down the vision
 * fallback chain when there is a bundle.
 */
export async function enrichRagHistory(opts: EnrichRagHistoryOptions): Promise<void> {
  const { prisma, context, personality, visionAuth, isGuestMode, userApiKey, sttDispatch } = opts;
  // With a bundle, each tier resolves its own key; a main key beside it would
  // be the wrong provider's.
  const auth =
    visionAuth !== undefined
      ? {
          visionAuth: keepOffOwnPlan(visionAuth),
          loggingContext: { userId: context.userId },
        }
      : {
          userApiKey,
          loggingContext: {
            userId: context.userId,
            apiKeySource: deriveApiKeySource(isGuestMode, userApiKey),
          },
        };
  await enrichConversationHistory(
    context.rawConversationHistory,
    context.preprocessedExtendedContextAttachments,
    prisma,
    visionDescriptionCache,
    atts => processAttachments(atts, personality, { isGuestMode, sttDispatch, ...auth })
  );
}
