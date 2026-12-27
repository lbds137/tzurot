/**
 * Response footer
 *
 * Builds the `-#` subtext footer appended to a character reply: the model line
 * (or a mode-only line), one fallback/failure notice, and bot-owner TTS
 * notices. Pure, so both the first send (`DiscordResponseSender`) and an
 * in-place rewrite of an existing reply (reroll) render the footer from the
 * same rules. The line composition itself is shared in
 * `@tzurot/common-types/constants/footerLines`.
 */

import { escapeMarkdown } from 'discord.js';
import { buildFooterLines } from '@tzurot/common-types/constants/footerLines';
import {
  FOOTER_LABELS,
  FOOTER_SEPARATOR,
  type FooterStyle,
  type ModeEndedFooterNotice,
  type PresetNotice,
} from '@tzurot/common-types/constants/footerVocabulary';
import { type QuotaFallbackCategoryValue } from '@tzurot/common-types/constants/error';
import { type IncognitoKind } from '@tzurot/common-types/types/schemas/message';
import { isBotOwner } from '@tzurot/common-types/utils/ownerMiddleware';

/** The response options that decide what the footer says. */
export interface ResponseFooterOptions {
  /** Model requested for generation (a router alias when a router picked the served model). */
  modelUsed?: string;
  /**
   * Effective provider that served the request (e.g., 'openrouter', 'zai-coding').
   * Picks the model-info URL and the `via z.ai` tag.
   */
  providerUsed?: string;
  /**
   * Provider of the fallback attempt that ALSO failed (auto-promotion or quota
   * fallback; may equal `providerUsed` when two models on the same route
   * failed). Together with `fallbackFailureCategory`, lets the `Failed:` line
   * name each route's reason or note `, both models` / `, both routes`.
   */
  fallbackProviderAttempted?: string;
  /**
   * Error category of the failed fallback attempt `fallbackProviderAttempted`
   * names (first further attempt when several failed). Absent on single-attempt
   * failures or older workers, in which case differing routes fall back to
   * `, both routes`.
   */
  fallbackFailureCategory?: string;
  /**
   * The configured (or auto-promoted) provider a SERVED fallback swap routed
   * away from — `providerUsed` is then the route that served the response.
   * A swap away from z.ai names it on the `Fallback:` line (`z.ai rate limited`).
   */
  fallbackFromProvider?: string;
  /**
   * `true` when a `zai-coding` preset fell through to OpenRouter upfront
   * because the user had no coding-plan key. Not rendered in the footer (the
   * model card names the missing key) and not forwarded by
   * `buildResponseFooter` — its real reader is the worker metadata passthrough
   * (`utils/resultMetadataPassthrough.ts`), which carries it for /inspect.
   */
  fallthroughTriggered?: boolean;
  /**
   * Tier-aware quota fallback that fired for this turn (worker metadata
   * passthrough) — the footer announces the swap, never silent.
   */
  quotaFallback?: {
    fromModel: string;
    category: QuotaFallbackCategoryValue;
  };
  /**
   * Set when the z.ai free-tier piggyback admission denied this guest request
   * (worker metadata passthrough) — renders `Fallback: <model> unavailable`;
   * the deny reason itself never reaches the client.
   */
  piggybackSkipped?: boolean;
  /** The denied piggyback model id, meaningful only alongside `piggybackSkipped`. */
  piggybackModel?: string;
  /**
   * The model id the provider reported serving. When `modelUsed` is a router
   * alias, this is the model the footer names.
   */
  routedModel?: string;
  /** The turn failed: its error category and reference id (`Failed: … · ref …`). */
  failure?: { category: string; referenceId?: string };
  /** Whether response was generated in guest mode (free model, no API key) */
  isGuestMode?: boolean;
  /** Whether this is an auto-response from channel activation (not @mention) */
  isAutoResponse?: boolean;
  /** Whether fresh mode was active (LTM retrieval skipped; memories kept) */
  freshModeEnabled?: boolean;
  /** Whether incognito mode was active (LTM storage skipped) */
  incognitoModeActive?: boolean;
  /** Which kind of incognito turn ran; absent from a result that predates the field. */
  incognitoKind?: IncognitoKind;
  /** Whether the reply arrived after its turn had timed out (`late` tag). */
  isLateReply?: boolean;
  /** The user's resolved footer style (config cascade); absent means the default. */
  footerStyle?: FooterStyle;
  /** One-time preset-change notices rendered in every footer style. */
  presetNotices?: readonly PresetNotice[];
  /** One-time timed privacy-mode ended notice rendered in every footer style. */
  modeEnded?: ModeEndedFooterNotice;
  /**
   * Bot-owner-visible TTS dispatch notices (e.g., "Mistral skipped because
   * reference audio >30s"). Surfaced as a `-# Voice:` line only when the user
   * receiving the response IS the bot owner; silent for everyone else (the
   * audio still plays via fallback, no UX disruption for normal users).
   */
  ttsNotices?: string[];
  /**
   * Discord user ID of the user this response is being sent to. Required to
   * gate `ttsNotices` rendering on `isBotOwner(recipientUserId)`. Optional
   * because not every caller surfaces notices, but if `ttsNotices` is set
   * without `recipientUserId`, the notices are silently dropped (fail-closed).
   */
  recipientUserId?: string;
}

/**
 * The owner-only voice line: one notice spelled out, several collapsed to a
 * count that points at `/inspect`. Silent for everyone but the bot owner, so
 * a personality with a too-long voice ref doesn't leak diagnostic noise to
 * its users. The audio still plays via fallback regardless.
 */
function buildOwnerOnlyVoiceLine(options: ResponseFooterOptions): string {
  const { ttsNotices, recipientUserId } = options;
  if (
    ttsNotices === undefined ||
    ttsNotices.length === 0 ||
    recipientUserId === undefined ||
    !isBotOwner(recipientUserId)
  ) {
    return '';
  }
  if (ttsNotices.length > 1) {
    return `\n-# ${FOOTER_LABELS.voice}: ${ttsNotices.length} notices${FOOTER_SEPARATOR}/inspect`;
  }
  // Escape markdown because the notice embeds user-controllable strings
  // (personality slug). Bot-owner-only scope keeps the impact cosmetic.
  return `\n-# ${FOOTER_LABELS.voice}: ${escapeMarkdown(ttsNotices[0])}`;
}

/** Build the footer string from response options, each line prefixed `\n-# `. */
export function buildResponseFooter(options: ResponseFooterOptions): string {
  const lines = buildFooterLines({
    style: options.footerStyle,
    modelUsed: options.modelUsed,
    routedModel: options.routedModel,
    providerUsed: options.providerUsed,
    fallbackFromProvider: options.fallbackFromProvider,
    fallbackProviderAttempted: options.fallbackProviderAttempted,
    fallbackFailureCategory: options.fallbackFailureCategory,
    quotaFallback: options.quotaFallback,
    piggybackSkipped: options.piggybackSkipped,
    piggybackModel: options.piggybackModel,
    failure: options.failure,
    isGuestMode: options.isGuestMode,
    isAutoResponse: options.isAutoResponse,
    freshModeEnabled: options.freshModeEnabled,
    incognitoModeActive: options.incognitoModeActive,
    incognitoKind: options.incognitoKind,
    isLateReply: options.isLateReply,
    modeEnded: options.modeEnded,
    presetNotices: options.presetNotices,
  });
  return lines.map(line => `\n-# ${line}`).join('') + buildOwnerOnlyVoiceLine(options);
}
