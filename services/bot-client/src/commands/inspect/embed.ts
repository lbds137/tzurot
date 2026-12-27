/**
 * Diagnostic embed builder for the inspect command summary view
 */

import { EmbedBuilder } from 'discord.js';
import {
  DISCORD_COLORS,
  sanitizeModelIdForDisplay,
  stripMarkdownDelimiters,
  toInertCodeSpan,
} from '@tzurot/common-types/constants/discord';
import { FINISH_REASONS } from '@tzurot/common-types/constants/finishReasons';
import { isAnthropicFamilyModelId, isRouterAliasModel } from '@tzurot/common-types/constants/ai';
import {
  type DiagnosticPayload,
  type DiagnosticTokenBudget,
} from '@tzurot/common-types/types/diagnostic';
import type { EstimatedCost } from '@tzurot/common-types/schemas/api/diagnostic';
import { knownContextWindow } from './contextWindow.js';
import { formatEstimatedCost } from './costLine.js';
import { formatTurnModeLine, memoriesSkipped } from './turnModeLine.js';

/**
 * Determine embed color based on diagnostic state
 */
export function getEmbedColor(payload: DiagnosticPayload): number {
  if (payload.error) {
    return DISCORD_COLORS.ERROR;
  }
  if (payload.llmResponse.finishReason === FINISH_REASONS.LENGTH) {
    return DISCORD_COLORS.WARNING;
  }
  return DISCORD_COLORS.SUCCESS;
}

/**
 * Format a finish reason with a status emoji prefix.
 * Natural completion (stop / end_turn / STOP / stop_sequence) → ✅
 * Length truncation → ⚠️
 * Content filter blocked → ⛔
 * Upstream provider failed mid-generation → ❌
 * Unknown sentinel → ❔
 * Anything else → rendered as an inert code span
 *
 * The decorated arms match our own `FINISH_REASONS` constants by exact string
 * equality, so each one interpolates that constant rather than provider text, and
 * is left bare. The default arm is the one carrying provider-controlled text, and
 * the Response field interpolates this return value straight into a Discord-parsed
 * embed field — so it goes through `toInertCodeSpan`, the same treatment the Error
 * field's message already gets — including that field's 200-character truncation
 * before wrapping, because the provider controls this string's length and
 * discord.js rejects an oversized field value when the embed is built.
 */
export function formatFinishReason(reason: string): string {
  switch (reason) {
    case FINISH_REASONS.STOP:
    case FINISH_REASONS.END_TURN:
    case FINISH_REASONS.STOP_GOOGLE:
    case FINISH_REASONS.STOP_SEQUENCE:
      return `${reason} ✅`;
    case FINISH_REASONS.LENGTH:
      return `${reason} ⚠️`;
    case FINISH_REASONS.CONTENT_FILTER:
      return `${reason} ⛔`;
    case FINISH_REASONS.ERROR:
      return `${reason} ❌`;
    case FINISH_REASONS.UNKNOWN:
      return `${reason} ❔`;
    default:
      return `${toInertCodeSpan(reason.substring(0, 200))}${reason.length > 200 ? '...' : ''}`;
  }
}

/**
 * Format the API → Pipeline reasoning extraction chain. Surfaces the leak class
 * by comparing what the OpenRouter API emitted (`apiReasoningLength`) against
 * what our pipeline ended up with (`reasoningKwargsLength`).
 *
 * - Both > 0 and equal → ✅ healthy extraction
 * - API > 0 but pipeline === 0 → ❌ pipeline leak (would fire if the LangChain
 *   __includeRawResponse contract breaks despite passing CI)
 * - Both === 0 → ⚠️ model emitted no structured reasoning (the known model-
 *   behavior leak class — model embedded planning into content directly)
 * - API > 0 and pipeline > 0 but mismatched → ⚠️ partial
 *
 * Returns null when reasoningDebug is absent (pre-PR-#895 logs).
 */
export function formatExtractionStatus(
  reasoningDebug: NonNullable<DiagnosticPayload['llmResponse']['reasoningDebug']> | undefined
): string | null {
  if (reasoningDebug === undefined) {
    return null;
  }
  const apiLen = reasoningDebug.apiReasoningLength;
  const pipelineLen = reasoningDebug.reasoningKwargsLength;
  // Pre-PR-#895 log fallback: apiReasoningLength is undefined
  if (apiLen === undefined) {
    return null;
  }
  if (apiLen === 0 && pipelineLen === 0) {
    return '⚠️ Model emitted no structured reasoning (may be embedded in content)';
  }
  if (apiLen > 0 && pipelineLen === 0) {
    return `❌ LEAK: ${apiLen.toLocaleString()} chars (API) → 0 chars (extracted)`;
  }
  if (apiLen === pipelineLen) {
    return `✅ ${apiLen.toLocaleString()} chars (API) → ${pipelineLen.toLocaleString()} chars (extracted)`;
  }
  return `⚠️ ${apiLen.toLocaleString()} chars (API) → ${pipelineLen.toLocaleString()} chars (extracted)`;
}

/**
 * Format the Memory section's "Found" line with a score range when memories exist.
 */
export function formatMemoryFoundLine(
  memories: DiagnosticPayload['memoryRetrieval']['memoriesFound']
): string {
  if (memories.length === 0) {
    return '**Found:** 0';
  }
  const scores = memories.map(m => m.score);
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  return `**Found:** ${memories.length} (scores ${min.toFixed(2)}–${max.toFixed(2)})`;
}

/**
 * Build the reasoning diagnostics field for the embed.
 *
 * Post-PR-#895: shows upstream provider + extraction-chain health rather than
 * the now-stale "<reasoning> tag interception" check (which always reads false
 * after the consumer-layer refactor).
 */
export function buildReasoningField(
  payload: DiagnosticPayload
): { name: string; value: string } | null {
  const thinking = payload.llmConfig.allParams.thinking as string | undefined;
  if (thinking === undefined) {
    return null;
  }

  const { llmResponse } = payload;
  const reasoningDebug = llmResponse.reasoningDebug;
  const lines: string[] = [`**Config:** thinking=${thinking}`];

  if (reasoningDebug?.upstreamProvider !== undefined) {
    // The SAME value the Model field renders — sanitized in both places, or
    // the fix covers one of the two lines that display it.
    lines.push(`**Upstream:** ${stripMarkdownDelimiters(reasoningDebug.upstreamProvider)}`);
  }

  const extractionStatus = formatExtractionStatus(reasoningDebug);
  if (extractionStatus !== null) {
    lines.push(`**Extraction:** ${extractionStatus}`);
  }

  return {
    name: '💭 Reasoning',
    value: lines.join('\n'),
  };
}

/** Strip the provider prefix and lowercase — the comparable model base. */
function bareModel(id: string): string {
  const lower = id.toLowerCase();
  const slash = lower.indexOf('/');
  return slash >= 0 ? lower.slice(slash + 1) : lower;
}

/** Same model modulo provider prefix and a date/version STAMP suffix.
 * Only `-<digits>` counts as a stamp (`claude-3-5-sonnet-20241022`) — dotted
 * or named suffixes (`-4.5`, `-turbo`, `-air`, `:free`) are DIFFERENT models
 * and must flag. A false "Served" line is honest info; a false negative
 * hides exactly the substitution this field exists to surface.
 *
 * NOT interchangeable with `namesSameModel` in common-types' discord.ts,
 * despite the near-identical name. That one strips ONLY the `z-ai/` prefix,
 * deliberately, because the footer must keep the arrow for a genuine swap
 * between two vendors sharing a model tail. This one strips ANY vendor
 * prefix, which is right for a diagnostic view and wrong for the footer.
 * Swapping one for the other silently changes which swaps are reported. */
function isSameModel(requested: string, served: string): boolean {
  const a = bareModel(requested);
  const b = bareModel(served);
  if (a === b) {
    return true;
  }
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return longer.startsWith(shorter) && /^-\d+$/.test(longer.slice(shorter.length));
}

/**
 * Build the Model field. "Family" is the namespace prefix from the model name
 * (e.g. "z-ai" from "z-ai/glm-4.7") — this is NOT the actual upstream OpenRouter
 * provider that handled the request. The real upstream lives in
 * reasoningDebug.upstreamProvider and is shown as a separate "Upstream" line
 * when available.
 *
 * Three distinct model ids compose independently here:
 * - `llmConfig.model` — what the user configured.
 * - `llmResponse.modelUsed` — what we asked the provider for. May already
 *   differ from `llmConfig.model` after a guest override or quota retarget.
 * - `llmResponse.routedModel` — what the provider reported actually running.
 *   Populated on essentially every response, not only routed ones — it
 *   differs from `modelUsed` both when a router alias (e.g.
 *   `openrouter/auto`) genuinely resolved and when the provider echoes a
 *   cosmetically different spelling of the same directly-requested model, so
 *   mere inequality does not by itself mean routing happened.
 *
 * A requested/served substitution and an alias-routing resolution are
 * orthogonal facts and can both fire on the same response (a retarget whose
 * target was itself a router alias).
 */
function buildModelField(
  llmConfig: DiagnosticPayload['llmConfig'],
  llmResponse: DiagnosticPayload['llmResponse']
): { name: string; value: string; inline: boolean } {
  // Silent model substitution is a diagnosis blind spot — when the model
  // that actually served differs from the requested one (guest overrides,
  // fallback retargets), show BOTH prominently. Normalized comparison:
  // provider prefixes ('z-ai/…' → bare) and version-suffixed variants
  // ('…-sonnet' served as '…-sonnet-20241022') are the SAME model.
  // Model, provider, served and routed ids take `sanitizeModelIdForDisplay`,
  // because `model` and `provider` are free-text `/preset` modal inputs validated
  // for length only, so an id like `[Free Nitro](http://evil.example)` would
  // otherwise render as a live masked link, and a bare URL would auto-link. The
  // provider-supplied upstream name takes `stripMarkdownDelimiters`. Sanitize at
  // RENDER only, never before a comparison, because stripping would change what
  // isSameModel considers equal.
  const served = llmResponse.modelUsed;
  const substituted = served.length > 0 && !isSameModel(llmConfig.model, served);
  const lines: string[] = substituted
    ? [
        `**Requested:** ${sanitizeModelIdForDisplay(llmConfig.model)}`,
        `⚠️ **Served:** ${sanitizeModelIdForDisplay(served)}`,
      ]
    : [`**Model:** ${sanitizeModelIdForDisplay(llmConfig.model)}`];
  // A router alias (e.g. openrouter/auto) resolves to a concrete model at
  // the provider; name what actually ran, independent of any requested/
  // served substitution above.
  // `served.length > 0` matches the `substituted` guard above: with no served
  // id there is nothing to compare against, and isSameModel(x, '') is false
  // for every non-empty x — so without it a payload missing modelUsed would
  // claim a routing resolution it cannot actually know happened.
  //
  // `isRouterAliasModel(served)` is the load-bearing gate, not the inequality
  // check below it. The provider-reported routed id is populated on
  // essentially every response, so `routedModel !== served` is not by itself
  // evidence that routing happened — a directly-requested concrete model is
  // routinely echoed back under a cosmetically different spelling that
  // `isSameModel`'s normalization doesn't happen to swallow (a `-latest` or
  // `-preview` suffix, a rename). This surface exists specifically to
  // diagnose routing, so labelling a mere provider echo `🔀 Routed:` is worse
  // than omitting the line: it tells the person debugging a routing question
  // that routing occurred when it did not. What actually means routing
  // happened is `served` being a known router alias — gate on that first, and
  // keep the inequality check only to suppress an alias that resolved to
  // itself. If raw provider-echo visibility is wanted later, that belongs on
  // a differently-labelled line, not this one — mirrors the footer's
  // `isRouterAliasModel` gate in packages/common-types/src/constants/discord.ts.
  const routedModel = llmResponse.routedModel;
  if (
    routedModel !== undefined &&
    routedModel.length > 0 &&
    served.length > 0 &&
    isRouterAliasModel(served) &&
    !isSameModel(routedModel, served)
  ) {
    lines.push(`🔀 **Routed:** ${sanitizeModelIdForDisplay(routedModel)}`);
  }
  lines.push(`**Family:** ${sanitizeModelIdForDisplay(llmConfig.provider)}`);
  const upstreamProvider = llmResponse.reasoningDebug?.upstreamProvider;
  if (upstreamProvider !== undefined) {
    lines.push(`**Upstream:** ${stripMarkdownDelimiters(upstreamProvider)}`);
  }
  lines.push(`**Temperature:** ${llmConfig.temperature ?? 'default'}`);
  return { name: '🤖 Model', value: lines.join('\n'), inline: true };
}

/**
 * Build the Response field with finish-reason emoji decoration and a LOW
 * completion-tokens warning.
 */
function buildResponseField(
  llmResponse: DiagnosticPayload['llmResponse'],
  estimatedCost?: EstimatedCost | null
): {
  name: string;
  value: string;
  inline: boolean;
} {
  const lowTokenWarning =
    llmResponse.completionTokens < 100 && llmResponse.completionTokens > 0 ? ' ⚠️ LOW' : '';
  const lines = [
    `**Finish Reason:** ${formatFinishReason(llmResponse.finishReason)}`,
    `**Prompt Tokens:** ${llmResponse.promptTokens}`,
    `**Completion Tokens:** ${llmResponse.completionTokens}${lowTokenWarning}`,
  ];
  // Provider-reported prefix-cache hit. Absent = provider reported no cache
  // activity (old logs predate the field); 0 = provider reported no cache
  // hits.
  if (llmResponse.cachedPromptTokens !== undefined) {
    const hitPercent =
      llmResponse.promptTokens > 0
        ? ` (${Math.round((llmResponse.cachedPromptTokens / llmResponse.promptTokens) * 100)}%)`
        : '';
    lines.push(`**Cached Tokens:** ${llmResponse.cachedPromptTokens}${hitPercent}`);
  }
  // Provider-reported cache-write count (the 1h caching tier's 2x-rate
  // tokens). Three-case shape: any family + nonzero renders (a real
  // provider report); anthropic + 0 renders (our tier's report);
  // non-anthropic + 0 omits (the LangChain mapper's passthrough of the
  // provider's cache_write_tokens: 0, not a signal we asked for anything).
  // Mirrors the extended view's family gate: the worker's injection gate scopes
  // OUR `cache_control` to the REQUESTED anthropic family (`modelUsed`), so a
  // reported cache write is only an expected signal there. On other families a
  // present 0 is the installed LangChain mapper's passthrough of the provider's
  // `prompt_tokens_details.cache_write_tokens: 0` (its `!= null` guard admits
  // zero), not a real measurement.
  if (
    llmResponse.cachedWriteTokens !== undefined &&
    (llmResponse.cachedWriteTokens > 0 || isAnthropicFamilyModelId(llmResponse.modelUsed ?? ''))
  ) {
    lines.push(`**Cache Write:** ${llmResponse.cachedWriteTokens}`);
  }
  if (estimatedCost !== null && estimatedCost !== undefined) {
    const hadCacheTokens =
      (llmResponse.cachedPromptTokens ?? 0) > 0 || (llmResponse.cachedWriteTokens ?? 0) > 0;
    lines.push(`**Est. cost:** ${formatEstimatedCost(estimatedCost, hadCacheTokens)}`);
  }
  return {
    name: '📤 Response',
    value: lines.join('\n'),
    inline: true,
  };
}

/**
 * Format the summary embed's Token Budget field value.
 * Known windows render percentage shares plus a >70% history sycophancy
 * warning; unknown windows render absolute counts with no percentages or warning.
 */
function formatTokenBudgetFieldValue(tokenBudget: DiagnosticTokenBudget): string {
  const windowSize = knownContextWindow(tokenBudget);
  if (windowSize === undefined) {
    return (
      `\`System: ${tokenBudget.systemPromptTokens.toLocaleString()}` +
      ` | Memory: ${tokenBudget.memoryTokensUsed.toLocaleString()}` +
      ` | History: ${tokenBudget.historyTokensUsed.toLocaleString()} tokens (window unknown)\``
    );
  }

  const historyPercent = Math.round((tokenBudget.historyTokensUsed / windowSize) * 100);
  const memoryPercent = Math.round((tokenBudget.memoryTokensUsed / windowSize) * 100);
  const systemPercent = Math.round((tokenBudget.systemPromptTokens / windowSize) * 100);

  const tokenBar = `System: ${systemPercent}% | Memory: ${memoryPercent}% | History: ${historyPercent}%`;
  const dangerWarning = historyPercent > 70 ? '\n⚠️ **History > 70%** - Sycophancy risk!' : '';
  return `\`${tokenBar}\`${dangerWarning}`;
}

/**
 * Build a summary embed with key diagnostic stats
 */
export function buildDiagnosticEmbed(
  payload: DiagnosticPayload,
  estimatedCost?: EstimatedCost | null
): EmbedBuilder {
  const { meta, memoryRetrieval, tokenBudget, llmConfig, llmResponse, timing, error } = payload;

  const title = error ? '❌ LLM Diagnostic (FAILED)' : '🔍 LLM Diagnostic Summary';

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(getEmbedColor(payload))
    .addFields(
      {
        name: '📝 Request',
        value: [
          `**ID:** \`${meta.requestId}\``,
          // User-created name, rendered without backticks — same masked-link
          // class as the model ids in buildModelField.
          `**Character:** ${stripMarkdownDelimiters(meta.personalityName)}`,
          `**User:** <@${meta.userId}>`,
          `**Channel:** <#${meta.channelId}>`,
        ].join('\n'),
        inline: true,
      },
      buildModelField(llmConfig, llmResponse),
      {
        name: '🧠 Memory',
        value: [
          formatMemoryFoundLine(memoryRetrieval.memoriesFound),
          `**Included:** ${memoryRetrieval.memoriesFound.filter(m => m.includedInPrompt).length}`,
          `**Memories skipped:** ${memoriesSkipped(memoryRetrieval.freshModeEnabled, meta.turnMode) ? 'Yes' : 'No'}`,
          formatTurnModeLine(meta.turnMode),
        ]
          .filter((line): line is string => line !== undefined)
          .join('\n'),
        inline: true,
      }
    );

  if (error) {
    embed.addFields({
      name: '🚨 Error',
      value: [
        `**Category:** ${error.category}`,
        // Truncate BEFORE wrapping: wrapping first would let the 200-char cut
        // land inside the span and remove the closing backtick, leaving an
        // unterminated code span. The '...' ellipsis is our own annotation,
        // not part of the provider message, so it stays outside the span.
        `**Message:** ${toInertCodeSpan(error.message.substring(0, 200))}${error.message.length > 200 ? '...' : ''}`,
        // Not wrapped through toInertCodeSpan: every producer reaching this field
        // generates the id internally via generateErrorReferenceId (base36 chars
        // only, no backticks/markdown) — see GenerationStep.ts and
        // generationFailureResult.ts. If referenceId ever carries provider- or
        // user-derived data, wrap it.
        error.referenceId !== undefined ? `**Reference:** \`${error.referenceId}\`` : '',
        `**Failed At:** ${error.failedAtStage}`,
      ]
        .filter(Boolean)
        .join('\n'),
      inline: false,
    });
  }

  embed.addFields(
    {
      name: '📊 Token Budget',
      value: formatTokenBudgetFieldValue(tokenBudget),
      inline: false,
    },
    buildResponseField(llmResponse, estimatedCost),
    {
      name: '⏱️ Timing',
      value: [
        `**Total:** ${timing.totalDurationMs}ms`,
        timing.memoryRetrievalMs !== undefined ? `**Memory:** ${timing.memoryRetrievalMs}ms` : '',
        timing.llmInvocationMs !== undefined ? `**LLM:** ${timing.llmInvocationMs}ms` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      inline: true,
    }
  );

  const reasoningField = buildReasoningField(payload);
  if (reasoningField !== null) {
    embed.addFields({ ...reasoningField, inline: false });
  }

  embed
    .setTimestamp(new Date(meta.timestamp))
    .setFooter({ text: 'Use the buttons and menu below to inspect details' });

  return embed;
}
