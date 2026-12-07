/**
 * RAG-path vision helpers: cross-provider auth resolution + history enrichment.
 *
 * `resolveRagVisionAuth` resolves the vision-provider key + provider + model ONCE
 * per request so every vision call site in the RAG path (history enrichment,
 * current-message inline fallback, referenced-message attachments) uses the
 * correct cross-provider key instead of the raw main-model key — which 401s when
 * the vision model lives on a different provider than the main model. All sites
 * share one personality + user per request, so a single resolution is correct.
 *
 * `enrichRagHistory` runs the history image-description / stored-reference
 * enrichment using that resolved auth.
 *
 * Extracted from `ConversationalRAGService` so the orchestration file stays under
 * the line cap and these branches are independently testable.
 *
 * Auth behaviour:
 * - When `apiKeyResolver` or `mainProvider` is omitted (legacy/test callers),
 *   passes `{ userApiKey: mainApiKey }` through.
 * - When `resolveVisionConfig` returns `failFast` (e.g. `VisionFallbackQuota`
 *   daily cap exhausted, no system fallback key configured, or piggyback
 *   admission denied) or throws, `resolveRagVisionAuth` returns
 *   `{ unavailable: true }` with no key so a main-provider key (such as a user's
 *   z.ai BYOK key or the owner's z.ai coding-plan key for a piggyback guest) is
 *   not sent cross-provider and `ModelFactory` does not substitute the system
 *   OpenRouter key. Downstream RAG vision call sites (`enrichRagHistory`,
 *   `ConversationInputProcessor`, `AttachmentProcessor`) skip user-attributed
 *   vision calls when `visionAuth.unavailable === true` (pinned by
 *   `ragVisionAuthFailFastSeam.test.ts`).
 */

import { type AIProvider } from '@tzurot/common-types/constants/ai';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type SttDispatch } from '@tzurot/common-types/types/sttProvider';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { resolveVisionConfig } from './visionAuthResolver.js';
import { processAttachments, deriveApiKeySource } from '../MultimodalProcessor.js';
import { enrichConversationHistory } from '../RAGUtils.js';
import { visionDescriptionCache } from '../../redis.js';
import type { ApiKeyResolver } from '../ApiKeyResolver.js';
import type { ConversationContext, ResolvedVisionAuth } from '../ConversationalRAGTypes.js';

const logger = createLogger('RagVisionAuth');

/** Inputs for {@link resolveRagVisionAuth}. */
export interface ResolveRagVisionAuthOptions {
  personality: LoadedPersonality;
  userId: string | undefined;
  isGuestMode: boolean;
  /** Main-model key (auth.apiKey) — drives the same-provider fast path only. */
  mainApiKey: string | undefined;
  /** Effective post-promotion provider (auth.provider). */
  mainProvider: AIProvider | undefined;
  /** Per-request idempotency anchor, forwarded to the vision auth bundle. */
  requestId?: string;
  /** Absent in legacy/test callers → degrade to passing the main key through. */
  apiKeyResolver?: ApiKeyResolver;
}

export async function resolveRagVisionAuth(
  opts: ResolveRagVisionAuthOptions
): Promise<ResolvedVisionAuth> {
  const { personality, userId, isGuestMode, mainApiKey, mainProvider, requestId, apiKeyResolver } =
    opts;

  if (apiKeyResolver === undefined || mainProvider === undefined) {
    return { userApiKey: mainApiKey };
  }

  try {
    const result = await resolveVisionConfig({
      personality,
      mainProvider,
      mainApiKey,
      isGuestMode,
      userId,
      requestId,
      apiKeyResolver,
    });
    if (result.kind === 'resolved') {
      return {
        userApiKey: result.config.apiKey,
        visionProvider: result.config.provider,
        model: result.config.model,
        // Provenance travels only with an opt-out: absent fields mean the pinned
        // block, which is also what every non-opted-out request must keep.
        ...(result.config.providerRoutingOptOut
          ? { source: result.config.source, providerRoutingOptOut: true }
          : {}),
      };
    }
    logger.warn(
      { userId, visionProvider: result.provider },
      'Vision config fail-fast in RAG path — skipping RAG vision calls'
    );
    return { unavailable: true };
  } catch (error) {
    logger.warn(
      { err: error, userId },
      'Vision config resolution threw in RAG path — skipping RAG vision calls'
    );
    return { unavailable: true };
  }
}

/** Inputs for {@link enrichRagHistory}. */
export interface EnrichRagHistoryOptions {
  prisma: PrismaClient;
  context: ConversationContext;
  personality: LoadedPersonality;
  /** Resolved cross-provider vision auth (from {@link resolveRagVisionAuth}). */
  visionAuth: ResolvedVisionAuth;
  isGuestMode: boolean;
  sttDispatch?: SttDispatch;
}

/**
 * Enrich conversation history with inline image descriptions + hydrated stored
 * references, using the cross-provider-resolved vision auth so history images on
 * a different provider than the main model don't 401.
 */
export async function enrichRagHistory(opts: EnrichRagHistoryOptions): Promise<void> {
  const { prisma, context, personality, visionAuth, isGuestMode, sttDispatch } = opts;
  await enrichConversationHistory(
    context.rawConversationHistory,
    context.preprocessedExtendedContextAttachments,
    prisma,
    visionDescriptionCache,
    visionAuth.unavailable === true
      ? undefined
      : atts =>
          processAttachments(atts, personality, {
            isGuestMode,
            userApiKey: visionAuth.userApiKey,
            sttDispatch,
            visionProvider: visionAuth.visionProvider,
            model: visionAuth.model,
            keyProvenance: visionAuth.source,
            providerRoutingOptOut: visionAuth.providerRoutingOptOut,
            loggingContext: {
              userId: context.userId,
              apiKeySource: deriveApiKeySource(isGuestMode, visionAuth.userApiKey),
            },
          })
  );
}
