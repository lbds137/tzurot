/**
 * FactExtractionService — the extraction worker's core flow (memory Phase 2 §3.2)
 *
 * One BullMQ job = one batch of episode ids for a (channel, personality)
 * window. The batch may span multiple personas (multi-user channels), so
 * episodes are grouped by personaId and each group gets its own scope-correct
 * extraction call.
 *
 * Failure posture: a budget denial, permanent model error, or malformed model
 * response writes NOTHING and leaves `memories.facts_extracted_at` unchanged so
 * a later backfill can retry (and a failed `forceReextract` preserves any prior
 * stamp). Valid extractions (including zero-result runs) commit all facts,
 * supersessions, and `memories.facts_extracted_at` in ONE transaction — any
 * failure during embedding, similarity lookup, commit, or a concurrent partial
 * claim (`ConcurrentExtractionConflictError`) throws out of `processBatch`
 * (rolling back the group transaction if open) so BullMQ retries the job (up to
 * 3 attempts). Retry trade-off: an uncommitted group's model call (and, for
 * live jobs, budget unit) is re-billed on retry; this is bounded (max 3) and
 * deliberate so partial groups never drop facts or write duplicates, while
 * already-committed groups skip before calling the model.
 */

import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import { parseApiError } from '../../utils/apiErrorParser.js';
import { warnRoutingExhaustedIfNeeded } from '../quotaFallback.js';
import type { FactExtractionJobData } from '@tzurot/common-types/types/jobs';
import {
  generateFactExtractionJobUuid,
  generateMemoryFactUuid,
  generateUsageLogUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  invokeSystemModel,
  type SystemModelInvoker,
  type SystemModelResult,
} from '../systemModel/systemModelCall.js';
import type { ExtractionBudget } from './ExtractionBudget.js';
import { groupEpisodesByPersona, type EpisodeGroup } from './episodeGrouping.js';
import { filterUnsuppressedFacts } from './erasedEntitySuppression.js';
import { type FactStore, type FactForContext } from './FactStore.js';
import {
  isProtectedFromAutoSupersession,
  type NewFact,
  type PreparedFact,
} from './factSupersessionWrite.js';
import {
  buildExtractionPrompt,
  extractionResponseSchema,
  extractJsonPayload,
  type ExtractedFact,
} from './extractionPrompt.js';

const logger = createLogger('FactExtractionService');

/** Token budget for the injected supersession context (council: budget, not fixed K). */
const SUPERSESSION_CONTEXT_TOKEN_BUDGET = 1500;

/**
 * Cosine-similarity floor for the always-on supersession fallback. 384-dim
 * cosine is noisy, so the floor is high and paired with an entity-tag overlap
 * guard; eval-tuning may move it (goldens are the instrument).
 */
const SIMILARITY_SUPERSESSION_THRESHOLD = 0.88;

/** Model-call timeout — extraction is background work, generous is fine.
 * GLM-5.2's reasoning on dense multi-episode batches was observed exceeding
 * 60s consistently (a too-tight timeout turns a slow batch into a poison
 * batch: timeout → busy → delay cycle, never completing). 180s still cut
 * calls whose siblings took 160s. Kept under the 300s fetch waits for headers. */
const EXTRACTION_TIMEOUT_MS = 290_000;

/**
 * Output-token cap for one extraction call. Sized off measured prod
 * `usage_logs.tokens_out` (p99 11159, max 13517 over 1278 extraction calls),
 * ~2.4x the observed max. Sized high on purpose: a cap
 * that truncates the JSON fact array mid-array surfaces as a parse failure and
 * silently loses facts. The distribution above was measured while prod extraction
 * ran the z.ai-direct route (inferred from the extraction provider setting, not
 * checked per row); OpenRouter may count reasoning tokens differently, so the
 * cap-hit warning in `invokeSystemModel` is the check after a provider switch.
 */
export const EXTRACTION_MAX_TOKENS = 32_768;

/**
 * The extraction provider is BUSY (rate limit, server error, timeout, network —
 * any transient shape). Extraction's response is DELAY, never downgrade: facts are
 * not time-sensitive, so unlike completions (which fall back to OpenRouter to
 * keep a waiting user responsive), the batch requeues until the provider
 * window recovers — extraction never bills a fallback provider. The worker
 * catches this and moves the job to the delayed set (owner directive: z.ai
 * peak hours delay extraction rather than costing OpenRouter money).
 */
export class ExtractionProviderBusyError extends Error {
  constructor(
    readonly category: string,
    cause: unknown,
    /**
     * Episode ids for the groups NOT yet completed when the provider went
     * busy (the busy group + all unprocessed groups). The worker shrinks the
     * requeued job's sourceMemoryIds to exactly these, so groups that already
     * succeeded are never re-run — re-running them would re-bill the model
     * call, re-consume budget, and write duplicate usage rows on every retry
     * of a sustained busy window.
     */
    readonly remainingMemoryIds: string[] = []
  ) {
    super(`Extraction provider busy (${category})`);
    this.name = 'ExtractionProviderBusyError';
    this.cause = cause;
  }
}

/**
 * Error categories that mean "provider busy — delay and retry", not "give up".
 *
 * QUOTA_EXCEEDED and CREDIT_EXHAUSTION are DELIBERATE divergences from
 * `PERMANENT_ERROR_CATEGORIES` (common-types error.ts), where both fail fast —
 * correct for completions, where a user is waiting and a drained key can't
 * serve them. Extraction is a background queue with the opposite trade-off:
 * fail-to-skip LOSES the batch's facts forever, while delaying costs nothing
 * and resumes automatically once the human remedy lands (credits topped up,
 * quota window reset). A sustained loop on these categories is escalated to
 * an error log by the worker (SUSTAINED_BUSY_ERROR_THRESHOLD) so a stuck
 * system key can't sit unnoticed at info level for days.
 *
 * ROUTING_EXHAUSTED is busy for the same reason: a host outage drains the
 * eligible set, so delaying costs nothing while skipping loses facts. A
 * config-induced exhaustion surfaces through the same SUSTAINED_BUSY_ERROR_THRESHOLD
 * escalation as the other categories.
 *
 * NETWORK is busy as well: a dropped connection says nothing about the batch, so it delays.
 */
const BUSY_CATEGORIES = new Set<string>([
  ApiErrorCategory.RATE_LIMIT,
  ApiErrorCategory.SERVER_ERROR,
  ApiErrorCategory.TIMEOUT,
  ApiErrorCategory.NETWORK,
  ApiErrorCategory.QUOTA_EXCEEDED,
  ApiErrorCategory.CREDIT_EXHAUSTION,
  ApiErrorCategory.ROUTING_EXHAUSTED,
]);

/**
 * The real extraction call — exported for the eval harness (same code path as
 * prod). Only the deadline and the attribution suffix are extraction's; the
 * provider routing and client construction are shared with every other
 * background model caller.
 */
export function invokeExtractionModel(prompt: string): Promise<SystemModelResult> {
  return invokeSystemModel(prompt, {
    appTitleSuffix: 'Extraction',
    timeoutMs: EXTRACTION_TIMEOUT_MS,
    maxTokens: EXTRACTION_MAX_TOKENS,
  });
}

export class FactExtractionService {
  private readonly invokeModel: SystemModelInvoker;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly factStore: FactStore,
    private readonly budget: ExtractionBudget,
    invokeModel: SystemModelInvoker = invokeExtractionModel
  ) {
    this.invokeModel = invokeModel;
  }

  /** Process one extraction batch. Returns the number of facts written. */
  async processBatch(job: FactExtractionJobData, bullmqJobId?: string): Promise<number> {
    const forceReextract = job.forceReextract === true;
    const episodes = await this.prisma.memory.findMany({
      where: {
        id: { in: job.sourceMemoryIds },
        personalityId: job.personalityId,
        visibility: 'normal',
        // Skip already-extracted episodes BEFORE budget consumption and model
        // calls unless this job is an explicit deliberate re-extraction.
        ...(forceReextract ? {} : { factsExtractedAt: null }),
      },
      select: { id: true, content: true, personaId: true, isFiction: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    if (episodes.length === 0) {
      logger.info(
        { jobId: bullmqJobId ?? job.windowStart, forceReextract },
        'No unextracted live episodes in batch — nothing to extract'
      );
      return 0;
    }

    const extractionJobId =
      bullmqJobId ??
      generateFactExtractionJobUuid(job.channelId, job.personalityId, job.sourceMemoryIds, {
        forceReextract,
      });

    // Group by persona: fact scope is (personality, persona), and a channel
    // batch can interleave multiple users. isFiction is pinned from the
    // group's FIRST episode — safe while episode writes never set is_fiction
    // (all rows false today); when R7 fiction-tagging wires that column, a
    // mixed batch needs per-episode handling (tracked in follow-ups).
    const { groups, omittedCount } = groupEpisodesByPersona(episodes, forceReextract);
    if (omittedCount > 0) {
      logger.info(
        { omittedCount, personalityId: job.personalityId },
        'Episodes left out of fact extraction: referenced content could not be separated'
      );
    }

    let written = 0;
    const pending = [...groups.values()];
    for (let i = 0; i < pending.length; i++) {
      try {
        written += await this.processGroup(job, pending[i], extractionJobId);
      } catch (error) {
        if (error instanceof ExtractionProviderBusyError) {
          // Provider busy: stop immediately (it's busy for the remaining
          // groups too) and hand the worker exactly the unfinished work —
          // the busy group plus everything after it. Completed groups stay
          // out of the requeue so they can't be re-billed.
          const remaining = pending.slice(i).flatMap(g => g.ids);
          throw new ExtractionProviderBusyError(error.category, error.cause, remaining);
        }
        throw error;
      }
    }
    return written;
  }

  /** Consume one budget unit for a group; owner-initiated backfill jobs are exempt. */
  private async admitGroup(job: FactExtractionJobData): Promise<boolean> {
    if (job.budgetExempt === true) {
      return true;
    }
    return this.budget.tryConsume(job.personalityId);
  }

  /** Extract one persona-scoped group and commit facts + done stamps atomically. */
  private async processGroup(
    job: FactExtractionJobData,
    group: EpisodeGroup,
    extractionJobId: string
  ): Promise<number> {
    const scope = { personalityId: job.personalityId, personaId: group.personaId };
    const forceReextract = job.forceReextract === true;

    // Every episode in the group was left out of the prompt: no model call and
    // no budget unit. The commit with no facts still stamps the ids done.
    if (group.texts.length === 0) {
      await this.factStore.commitExtractionGroup({
        personalityId: job.personalityId,
        personaId: group.personaId,
        memoryIds: group.ids,
        facts: [],
        // A commit that only stamps must never retire facts, even in a forced job.
        forceReextract: false,
      });
      return 0;
    }

    // Cost tripwire FIRST — every extracted group costs a model call whether
    // or not the facts are read back into prompts. Owner-initiated
    // backfill jobs are exempt (finite job set, deliberate consumption); the
    // busy-path refund below mirrors this gate so the counter stays balanced.
    if (!(await this.admitGroup(job))) {
      return 0;
    }

    const excludeSourceIds = forceReextract ? group.ids : undefined;
    const knownFacts =
      excludeSourceIds === undefined
        ? await this.factStore.getRecentActiveFacts(
            job.personalityId,
            group.personaId,
            SUPERSESSION_CONTEXT_TOKEN_BUDGET
          )
        : await this.factStore.getRecentActiveFacts(
            job.personalityId,
            group.personaId,
            SUPERSESSION_CONTEXT_TOKEN_BUDGET,
            excludeSourceIds
          );

    const prompt = buildExtractionPrompt(group.texts, knownFacts, group.isFiction);

    let modelResult: SystemModelResult;
    try {
      modelResult = await this.invokeModel(prompt);
    } catch (error) {
      // Transient provider failures (rate limit / 5xx / timeout / network / quota) mean
      // BUSY, not broken: propagate so the worker delays the whole batch —
      // facts aren't time-sensitive, and extraction never downgrades to a
      // fallback provider (owner directive). Permanent shapes keep
      // fail-to-skip (and leave facts_extracted_at NULL).
      const category = parseApiError(error).category;
      // The category form is used because this catch receives no RetryError and the category is already parsed; if this path is ever wrapped in withRetry, switch to warnRoutingExhaustedForError.
      warnRoutingExhaustedIfNeeded(category, getSystemSetting('extractionModel'));
      if (BUSY_CATEGORIES.has(category)) {
        // Busy spent zero tokens — refund the unit so a sustained busy window
        // (30-min requeue cycles for hours) can't burn the daily cap and make
        // the tripwire skip real batches once the provider recovers. Gated on
        // the same flag as tryConsume: an exempt job never consumed a unit,
        // so refunding one would corrupt the counter downward.
        if (job.budgetExempt !== true) {
          await this.budget.refund(job.personalityId);
        }
        throw new ExtractionProviderBusyError(category, error);
      }
      logger.warn({ err: error, ...scope }, 'Extraction model call failed — skipping group');
      return 0;
    }

    const parsed = this.parseResponse(modelResult.content, scope);
    // Usage is logged only once the call is known non-busy (the busy path
    // throws above, before any row) so a delayed-and-requeued batch can't
    // double-count. Parse failures DO log usage — the tokens were spent.
    await this.logExtractionUsage(group.personaId, modelResult, scope);
    if (parsed === null) {
      return 0; // unparseable / schema-invalid: do NOT mark episodes done
    }

    // Prepare all embeddings and supersession targets BEFORE opening the DB
    // transaction; any embedding or lookup error aborts before committing so
    // neither partial facts nor facts_extracted_at stamps land.
    // Runs before embedding/commit (same narrow window as restatesForgottenFact:
    // an account deletion committing mid-extraction is not re-checked inside commitExtractionGroup).
    const unsuppressed = await filterUnsuppressedFacts({
      prisma: this.prisma,
      personalityId: job.personalityId,
      personaId: group.personaId,
      oldestSourceAt: group.oldestSourceAt,
      episodeCount: group.ids.length,
      facts: parsed,
    });
    const prepared: PreparedFact[] = [];
    for (const fact of unsuppressed) {
      const ready = await this.prepareExtractedFact(job, group, knownFacts, fact, extractionJobId);
      if (ready !== null) {
        prepared.push(ready);
      }
    }

    // Zero-result extractions (`parsed.length === 0`) still commit with
    // `facts: []` so `memories.facts_extracted_at` is stamped and future
    // backfills do not re-run them.
    const { writtenCount } = await this.factStore.commitExtractionGroup({
      personalityId: job.personalityId,
      personaId: group.personaId,
      memoryIds: group.ids,
      facts: prepared,
      forceReextract,
    });

    logger.info(
      {
        ...scope,
        extracted: parsed.length,
        written: writtenCount,
        knownFactCount: knownFacts.length,
      },
      'Extraction group complete'
    );
    return writtenCount;
  }

  /**
   * Record one usage_logs row per extraction model call, attributed to the
   * persona's owning user (their conversation generated the batch) — the same
   * ledger chat completions write to, so extraction spend is queryable
   * in-system instead of only on the provider dashboard. Fail-soft: a usage
   * bookkeeping failure must never cost an extraction batch.
   */
  private async logExtractionUsage(
    personaId: string,
    modelResult: SystemModelResult,
    scope: { personalityId: string; personaId: string }
  ): Promise<void> {
    try {
      const persona = await this.prisma.persona.findUnique({
        where: { id: personaId },
        select: { ownerId: true },
      });
      if (persona === null) {
        logger.warn({ ...scope }, 'Extraction usage row skipped — persona row not found');
        return;
      }
      // From the call result, not a re-read: extractionModel is live-editable
      // and a batch can run 180s, so re-reading here would bill the batch to
      // whatever the setting says now rather than what it actually used.
      const model = modelResult.model;
      const provider = modelResult.provider;
      const createdAt = new Date();
      await this.prisma.usageLog.create({
        data: {
          id: generateUsageLogUuid(persona.ownerId, model, createdAt),
          userId: persona.ownerId,
          provider,
          model,
          tokensIn: modelResult.tokensIn,
          tokensOut: modelResult.tokensOut,
          requestType: 'fact_extraction',
          createdAt,
          personalityId: scope.personalityId,
        },
      });
    } catch (error) {
      logger.warn({ err: error, ...scope }, 'Extraction usage row failed — continuing');
    }
  }

  /** JSON.parse + zod safeParse; null on ANY malformation (fail-to-skip). */
  private parseResponse(
    raw: string,
    scope: { personalityId: string; personaId: string }
  ): ExtractedFact[] | null {
    let json: unknown;
    try {
      json = JSON.parse(extractJsonPayload(raw));
    } catch {
      // Response content is derived conversation content — log only its shape
      // (00-critical: never log message content).
      logger.warn(
        { ...scope, responseLength: raw.length },
        'Extraction response not JSON — skipped'
      );
      return null;
    }
    const result = extractionResponseSchema.safeParse(json);
    if (!result.success) {
      logger.warn(
        { ...scope, issues: result.error.issues.slice(0, 3) },
        'Extraction response failed schema — skipped'
      );
      return null;
    }
    return result.data.facts;
  }

  /**
   * Resolve conflict targets (LLM index + always-on similarity fallback) and
   * precompute the embedding before the group commit transaction opens.
   *
   * @returns null when the statement restates a fact the user forgot after this
   * evidence, so it is not written
   */
  private async prepareExtractedFact(
    job: FactExtractionJobData,
    group: EpisodeGroup,
    knownFacts: FactForContext[],
    fact: ExtractedFact,
    extractionJobId: string
  ): Promise<PreparedFact | null> {
    const excludeSourceIds = job.forceReextract === true ? group.ids : undefined;
    const factId = generateMemoryFactUuid(job.personalityId, group.personaId, fact.statement);
    const supersededIds = new Set<string>();
    // Locked facts and user-authored corrections are never retired, only
    // yielded to when their evidence is newer.
    const protectedConflictIds = new Set<string>();
    const addConflict = (target: { id: string; isLocked: boolean; tier: string }): void => {
      // Never self: verbatim re-assertion produces the same deterministic id.
      if (target.id === factId) {
        return;
      }
      (isProtectedFromAutoSupersession(target) ? protectedConflictIds : supersededIds).add(
        target.id
      );
    };

    // LLM-named target: index into the injected list, bounds-checked (an
    // out-of-range index is model noise, not a crash).
    if (fact.supersedesIndex !== null && fact.supersedesIndex < knownFacts.length) {
      addConflict(knownFacts[fact.supersedesIndex]);
    }

    const newFact: NewFact = {
      personalityId: job.personalityId,
      personaId: group.personaId,
      statement: fact.statement,
      entityTags: fact.entityTags,
      salience: fact.salience,
      isFiction: group.isFiction,
      sourceMemoryIds: group.ids,
      validFrom: group.newestSourceAt,
      extractionJobId,
    };

    const embedding = await this.factStore.embedStatement(fact.statement);
    if (await this.restatesForgottenFact(newFact, embedding)) {
      return null;
    }

    // Always-on similarity fallback: catches targets outside the injected
    // window. High floor + entity-tag overlap guard against 384-dim noise.
    const candidates =
      excludeSourceIds === undefined
        ? await this.factStore.findSimilarActiveFacts(embedding, job.personalityId, group.personaId)
        : await this.factStore.findSimilarActiveFacts(
            embedding,
            job.personalityId,
            group.personaId,
            5,
            excludeSourceIds
          );
    for (const candidate of candidates) {
      // Candidates are similarity-ordered, but each is checked (defensive).
      // The tag overlap keeps "Bob likes tea" off "Alice likes tea".
      if (isSameSubjectMatch(fact.entityTags, candidate)) {
        addConflict(candidate);
      }
    }

    return {
      fact: newFact,
      supersededIds: [...supersededIds],
      protectedConflictIds: [...protectedConflictIds],
      embedding,
    };
  }

  /** True when a near-identical fact was forgotten after this fact's evidence.
   * Runs before the claim transaction, so a forget landing mid-extraction is not seen. */
  private async restatesForgottenFact(fact: NewFact, embedding: number[]): Promise<boolean> {
    const forgotten = await this.factStore.findForgottenFacts(
      embedding,
      fact.personalityId,
      fact.personaId,
      fact.validFrom
    );
    const match = forgotten.find(candidate => isSameSubjectMatch(fact.entityTags, candidate));
    if (match === undefined) {
      return false;
    }
    logger.info(
      {
        personalityId: fact.personalityId,
        personaId: fact.personaId,
        forgottenFactId: match.id,
        episodeCount: fact.sourceMemoryIds.length,
      },
      'Extracted fact dropped — it restates a forgotten fact'
    );
    return true;
  }
}

/** Similar enough, and about an overlapping subject, to be the same matter. */
function isSameSubjectMatch(
  entityTags: string[],
  candidate: { similarity: number; entityTags: string[] }
): boolean {
  return (
    candidate.similarity >= SIMILARITY_SUPERSESSION_THRESHOLD &&
    hasEntityOverlap(entityTags, candidate.entityTags)
  );
}

/** Entity-tag overlap guard for similarity-based supersession. */
export function hasEntityOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) {
    return false;
  }
  const bSet = new Set(b.map(t => t.toLowerCase()));
  return a.some(t => bSet.has(t.toLowerCase()));
}
