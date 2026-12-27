/**
 * Response footer builder.
 *
 * Composes the `-#` subtext lines under a character reply from the reply's
 * result metadata and the user's footer style. Two kinds of line:
 *
 * - **Line 1** — `[<served>](<url>) · <tags>`, or `Mode: <tags>` when
 *   the model line is hidden (`off`, or no model known). The served model is
 *   the one the provider reported, so a router alias names what it picked and
 *   carries a `free router` / `auto router` tag instead.
 * - **Line 2** — one notice: `Failed: <reason> · ref <id>` on an error turn,
 *   else `Fallback: <reason>` on a swap, else `Fallback: <model> unavailable`
 *   on a denied piggyback. Notices render in every style, `off` included.
 *
 * Every word comes from `footerVocabulary.ts`. The strip patterns in
 * `discord.ts` are generated from the same tables.
 */

import {
  AIProvider,
  FREE_ROUTER_MODEL,
  buildModelInfoUrl,
  isFreeModel,
  isRouterAliasModel,
} from './ai.js';
import {
  BOT_FOOTER_PATTERNS,
  sanitizeCharacterNameForDisplay,
  sanitizeModelIdForDisplay,
  sanitizePresetNameForDisplay,
} from './discord.js';
import { type QuotaFallbackCategoryValue } from './error.js';
import {
  DEFAULT_FOOTER_STYLE,
  FOOTER_BOTH_MODELS_SUFFIX,
  FOOTER_BOTH_ROUTES_SUFFIX,
  FOOTER_FAILED_JOINERS,
  FOOTER_FAILURE_ONLY_REASON,
  FOOTER_FALLBACK_REASON,
  FOOTER_LABELS,
  FOOTER_MODE_TAGS,
  FOOTER_MODE_TAG_ORDER,
  FOOTER_ROUTE_NAMES,
  FOOTER_ROUTE_TAGS,
  FOOTER_SEPARATOR,
  FOOTER_UNAVAILABLE,
  FOOTER_ZAI_ROUTE_PREFIX,
  MAX_PRESET_NOTICES_PER_REPLY,
  MODE_ENDED_ALL_CHARACTERS_LABEL,
  PRESET_NOTICE_TEMPLATES,
  resolveModeEndedTemplate,
  type FooterModeTag,
  type FooterStyle,
  type ModeEndedFooterNotice,
  type PresetNotice,
} from './footerVocabulary.js';
import { type IncognitoKind } from '../types/schemas/message.js';

/** Visible-character budget for the words-style model line before tags drop. */
export const WORDS_LINE_BUDGET = 60;

/** The metadata the footer is built from. Every field is optional. */
export interface FooterInput {
  /** The user's resolved footer style; absent means the default. */
  style?: FooterStyle;
  /** Requested model (a router alias when a router picked the served model). */
  modelUsed?: string;
  /** Model the provider reported serving. */
  routedModel?: string;
  /** Provider that served the turn. */
  providerUsed?: string;
  /** Route a served swap left (a z.ai → OpenRouter swap carries `zai-coding`). */
  fallbackFromProvider?: string;
  /** Provider of a failed fallback attempt (may equal `providerUsed` when two models on one route failed). */
  fallbackProviderAttempted?: string;
  /** Error category of the failed fallback attempt `fallbackProviderAttempted` names. */
  fallbackFailureCategory?: string;
  /** A model swap this turn. */
  quotaFallback?: { fromModel: string; category: QuotaFallbackCategoryValue };
  /** The z.ai piggyback admission denied this guest turn. */
  piggybackSkipped?: boolean;
  /** The denied piggyback model id. */
  piggybackModel?: string;
  /** The turn failed: the error category and its reference id. */
  failure?: { category: string; referenceId?: string };
  isGuestMode?: boolean;
  isAutoResponse?: boolean;
  freshModeEnabled?: boolean;
  incognitoModeActive?: boolean;
  /**
   * Which kind of incognito turn ran. Absent on a result from a worker that
   * predates this field; that case keeps the older tags.
   */
  incognitoKind?: IncognitoKind;
  /** The reply was delivered after its turn had timed out. */
  isLateReply?: boolean;
  /** One-time preset-change notices appended after the notice line in every style. */
  presetNotices?: readonly PresetNotice[];
  /** One-time timed privacy-mode ended notice rendered after fallback/failure and before preset notices. */
  modeEnded?: ModeEndedFooterNotice;
}

/** A model id as shown: exact provider slug sanitized for link text, never truncated. */
export function footerModelName(modelId: string): string {
  const sanitized = sanitizeModelIdForDisplay(modelId);
  return sanitized.length > 0 ? sanitized : 'unknown';
}

/** Served model and the router tag that picked it, if any. */
function resolveServed(
  modelUsed: string,
  routedModel: string | undefined
): { served: string; routerTag?: string } {
  if (!isRouterAliasModel(modelUsed)) {
    return { served: modelUsed };
  }
  if (routedModel === undefined || routedModel.length === 0 || routedModel === modelUsed) {
    // The router's pick is unknown: name the alias itself, with no router tag.
    return { served: modelUsed };
  }
  const routerTag =
    modelUsed === FREE_ROUTER_MODEL ? FOOTER_ROUTE_TAGS.freeRouter : FOOTER_ROUTE_TAGS.autoRouter;
  return { served: routedModel, routerTag };
}

/**
 * The privacy tags a turn carries, from the two switches and the incognito
 * kind. An absent kind comes from a worker that predates the field, so it
 * keeps the tags that field-less results always got.
 */
function privacyTags(input: FooterInput): FooterModeTag[] {
  const fresh = input.freshModeEnabled === true;
  if (input.incognitoModeActive !== true) {
    return fresh ? ['fresh'] : [];
  }
  if (input.incognitoKind === 'summon') {
    return ['stranger'];
  }
  if (input.incognitoKind === 'session') {
    return fresh ? ['incognito'] : ['offRecord'];
  }
  return fresh ? ['fresh', 'incognito'] : ['incognito'];
}

/** The mode tags this turn carries, in render order. */
function activeModeTags(
  input: FooterInput,
  served: string | undefined,
  routerTag?: string
): FooterModeTag[] {
  const freeModel = served !== undefined && isFreeModel(served);
  const freeAlias = isFreeModel(input.modelUsed ?? '');
  const privacy = new Set(privacyTags(input));
  const flags: Record<FooterModeTag, boolean> = {
    // `free router` already says free; the free ROUTE discloses, but `off` hides the model line so its route tag cannot render — a free alias under the configured model keeps the tag even when the routed id is not free-suffixed.
    free:
      routerTag !== FOOTER_ROUTE_TAGS.freeRouter &&
      (input.isGuestMode === true || freeModel || freeAlias),
    fresh: privacy.has('fresh'),
    offRecord: privacy.has('offRecord'),
    incognito: privacy.has('incognito'),
    stranger: privacy.has('stranger'),
    late: input.isLateReply === true,
    autoReply: input.isAutoResponse === true,
  };
  return FOOTER_MODE_TAG_ORDER.filter(tag => flags[tag]);
}

/** Mode tags as one segment (compact: emoji, space-joined) or segments (words). */
function modeSegments(tags: readonly FooterModeTag[], style: FooterStyle): string[] {
  if (tags.length === 0) {
    return [];
  }
  if (style === 'words') {
    return tags.map(tag => FOOTER_MODE_TAGS[tag].word);
  }
  return [tags.map(tag => FOOTER_MODE_TAGS[tag].emoji).join(' ')];
}

/** Length of a line as Discord shows it: the link markup counts only its label. */
export function visibleFooterLength(line: string): number {
  return line.replace(/\[([^[\]]*)\]\(<[^>]*>\)/g, '$1').length;
}

/** Words-style overflow: drop auto-reply, then late, then via z.ai, until the line fits. */
function fitWordsLine(head: string, route: string[], tags: FooterModeTag[]): string {
  const compose = (r: string[], t: FooterModeTag[]): string =>
    [head, ...r, ...modeSegments(t, 'words')].join(FOOTER_SEPARATOR);
  let currentRoute = [...route];
  let currentTags = [...tags];
  const drops: (() => void)[] = [
    () => (currentTags = currentTags.filter(tag => tag !== 'autoReply')),
    () => (currentTags = currentTags.filter(tag => tag !== 'late')),
    () => (currentRoute = currentRoute.filter(seg => seg !== FOOTER_ROUTE_TAGS.viaZai)),
  ];
  let line = compose(currentRoute, currentTags);
  for (const drop of drops) {
    if (visibleFooterLength(line) <= WORDS_LINE_BUDGET) {
      break;
    }
    drop();
    line = compose(currentRoute, currentTags);
  }
  return line;
}

/** Line 1: the model line, the mode-only line, or nothing. */
function buildFirstLine(input: FooterInput, style: FooterStyle): string | null {
  const modelUsed = input.modelUsed;
  const hasModel = modelUsed !== undefined && modelUsed.length > 0;
  // The `free` tag keys off the SERVED model, so resolve it before the
  // hidden-model branch: an `off` turn served by a `:free` model keeps the
  // free tag on its Mode line (demotion disclosure rides the footer).
  const resolved = hasModel ? resolveServed(modelUsed, input.routedModel) : undefined;
  if (style === 'off' || resolved === undefined) {
    const tags = activeModeTags(input, resolved?.served);
    // A hidden model line renders its modes in the compact form unless words was chosen.
    const modeStyle: FooterStyle = style === 'words' ? 'words' : 'compact';
    return tags.length === 0
      ? null
      : `${FOOTER_LABELS.mode}: ${modeSegments(tags, modeStyle).join(FOOTER_SEPARATOR)}`;
  }
  const { served, routerTag } = resolved;
  const url = buildModelInfoUrl(served, input.providerUsed);
  const head = `[${footerModelName(served)}](<${url}>)`;
  const route: string[] = [];
  if (input.providerUsed === (AIProvider.ZaiCoding as string)) {
    route.push(FOOTER_ROUTE_TAGS.viaZai);
  }
  if (routerTag !== undefined) {
    route.push(routerTag);
  }
  const tags = activeModeTags(input, served, routerTag);
  if (style === 'words') {
    return fitWordsLine(head, route, tags);
  }
  return [head, ...route, ...modeSegments(tags, style)].join(FOOTER_SEPARATOR);
}

/** Footer wording for a failure category, swap categories included. */
export function footerFailureReason(category: string): string {
  // Bracket lookup on these tables would resolve Object.prototype members
  // (`'constructor'` → a function), so each table is read only through its
  // hasOwn-checked key; anything else stays unknown.
  const swapTable = FOOTER_FALLBACK_REASON as Record<string, string | null | undefined>;
  const swap = Object.hasOwn(swapTable, category) ? swapTable[category] : undefined;
  if (typeof swap === 'string') {
    return swap;
  }
  const onlyTable = FOOTER_FAILURE_ONLY_REASON as Record<string, string | undefined>;
  const only = Object.hasOwn(onlyTable, category) ? onlyTable[category] : undefined;
  return only ?? FOOTER_FAILURE_ONLY_REASON.unknown;
}

/** Characters a reference id may carry in the footer. */
const REF_ID_DISALLOWED = /[^A-Za-z0-9_-]/g;

/**
 * A reference id as the footer renders it: every character outside the ref
 * alphabet removed. Empty when nothing survives. Callers rendering the ref
 * skip it in that case, and a consumer deciding whether the footer carries
 * the exact id compares this against the raw id (bot-client's
 * `stripFooterCarriedSpoiler` strips the spoiler only when sanitization leaves
 * the id unchanged).
 */
export function sanitizeFooterRefId(referenceId: string): string {
  return referenceId.replace(REF_ID_DISALLOWED, '');
}

/** Display name for a known LLM route, or undefined when absent/unrecognised. */
function footerRouteName(provider: string | undefined): string | undefined {
  if (provider === undefined) {
    return undefined;
  }
  const routeTable = FOOTER_ROUTE_NAMES as Record<string, string | undefined>;
  return Object.hasOwn(routeTable, provider) ? routeTable[provider] : undefined;
}

/** Compose the body of a `Failed:` line (everything between `Failed: ` and any ` · ref <id>`). */
function formatFailedNoticeBody(primaryReason: string, input: FooterInput): string {
  const attempted = input.fallbackProviderAttempted;
  if (attempted === undefined || attempted.length === 0) {
    return primaryReason;
  }
  const primaryRoute = footerRouteName(input.providerUsed);
  if (input.providerUsed === attempted && primaryRoute !== undefined) {
    return `${primaryReason}${FOOTER_BOTH_MODELS_SUFFIX}`;
  }
  const fallbackRoute = footerRouteName(attempted);
  const fallbackCategory = input.fallbackFailureCategory;
  if (
    primaryRoute !== undefined &&
    fallbackRoute !== undefined &&
    fallbackCategory !== undefined &&
    fallbackCategory.length > 0
  ) {
    const fallbackReason = footerFailureReason(fallbackCategory);
    if (primaryReason === fallbackReason) {
      return `${primaryReason}${FOOTER_FAILED_JOINERS.on}${primaryRoute}${FOOTER_FAILED_JOINERS.and}${fallbackRoute}`;
    }
    return `${primaryRoute}${FOOTER_FAILED_JOINERS.reason}${primaryReason}${FOOTER_FAILED_JOINERS.comma}${fallbackRoute}${FOOTER_FAILED_JOINERS.reason}${fallbackReason}`;
  }
  return `${primaryReason}${FOOTER_BOTH_ROUTES_SUFFIX}`;
}

/** Line 2: one notice, or nothing. */
function buildNoticeLine(input: FooterInput): string | null {
  if (input.failure !== undefined) {
    const body = formatFailedNoticeBody(footerFailureReason(input.failure.category), input);
    const ref = sanitizeFooterRefId(input.failure.referenceId ?? '');
    const refPart = ref.length > 0 ? `${FOOTER_SEPARATOR}ref ${ref}` : '';
    return `${FOOTER_LABELS.failed}: ${body}${refPart}`;
  }
  const leftZai = input.fallbackFromProvider === (AIProvider.ZaiCoding as string);
  const routePrefix = leftZai ? FOOTER_ZAI_ROUTE_PREFIX : '';
  const reason =
    input.quotaFallback !== undefined ? FOOTER_FALLBACK_REASON[input.quotaFallback.category] : null;
  if (reason !== null) {
    return `${FOOTER_LABELS.fallback}: ${routePrefix}${reason}`;
  }
  if (input.piggybackSkipped === true && typeof input.piggybackModel === 'string') {
    // An id that sanitizes to nothing has no news — render no line rather than
    // `unknown unavailable`.
    if (sanitizeModelIdForDisplay(input.piggybackModel) === '') {
      return null;
    }
    return `${FOOTER_LABELS.fallback}: ${footerModelName(input.piggybackModel)} ${FOOTER_UNAVAILABLE}`;
  }
  if (
    leftZai &&
    input.quotaFallback === undefined &&
    input.providerUsed !== undefined &&
    input.providerUsed !== input.fallbackFromProvider
  ) {
    // The arm names the route left only when no reason rendered AND the
    // served provider is known; guest_mode renders none by the settled
    // TASK-817/826 composition.
    return `${FOOTER_LABELS.fallback}: ${routePrefix}${FOOTER_UNAVAILABLE}`;
  }
  return null;
}

/** One-time privacy-mode ended notice line, or null when absent or timestamp invalid. */
function buildModeEndedLine(notice: ModeEndedFooterNotice | undefined): string | null {
  if (notice === undefined) {
    return null;
  }
  const unix = Math.floor(Date.parse(notice.endedAt) / 1000);
  if (!Number.isFinite(unix) || unix < 0) {
    return null;
  }
  const { prefix, suffix } = resolveModeEndedTemplate(notice);
  const label =
    notice.scope === 'all'
      ? MODE_ENDED_ALL_CHARACTERS_LABEL
      : sanitizeCharacterNameForDisplay(notice.characterName);
  return `${prefix}${label} ended <t:${unix}:R>. ${suffix}`;
}

/** Preset-change notice lines, capped at MAX_PRESET_NOTICES_PER_REPLY. */
function buildPresetNoticeLines(notices: readonly PresetNotice[] | undefined): string[] {
  if (notices === undefined || notices.length === 0) {
    return [];
  }
  return notices.slice(0, MAX_PRESET_NOTICES_PER_REPLY).map(({ presetName, changeKind }) => {
    const { prefix, suffix } = PRESET_NOTICE_TEMPLATES[changeKind];
    return `${prefix}${sanitizePresetNameForDisplay(presetName)}${suffix}`;
  });
}

/**
 * The footer lines for a reply, each WITHOUT the `-# ` prefix, in render
 * order. Empty when nothing applies.
 */
export function buildFooterLines(input: FooterInput): string[] {
  const style = input.style ?? DEFAULT_FOOTER_STYLE;
  const lines = [
    buildFirstLine(input, style),
    buildNoticeLine(input),
    buildModeEndedLine(input.modeEnded),
  ].filter((line): line is string => line !== null);
  return [...lines, ...buildPresetNoticeLines(input.presetNotices)];
}

/** Whole-line, non-global copies of the two lines that carry mode tags. */
const MODE_TAG_LINE_MATCHERS: readonly RegExp[] = [
  BOT_FOOTER_PATTERNS.MODEL,
  BOT_FOOTER_PATTERNS.MODE,
].map(pattern => new RegExp(`^(?:${pattern.source})$`));

/** The optional label/swap prefix and (for a model line) the link, leaving the tag tail. */
const TAG_LINE_HEAD = /^-# (?:[^:[\n]+: )?(?:[^\n[]*→ )?(?:\[[^\]]*\]\(<[^>]*>\))?/;

/**
 * Does a rendered message's footer carry this mode tag, in either style? Reads
 * the model line or the mode-only line; the legacy standalone mode lines
 * (`-# 👻 Incognito Mode • …`) are the caller's to check.
 *
 * Route-tag values (`via z.ai`, `free router`, `auto router`) are removed
 * before the token split, so their words never read as mode words (pinned by
 * the route-tag negative case in the `footerHasModeTag` tests).
 */
export function footerHasModeTag(content: string, tag: FooterModeTag): boolean {
  const { word, emoji } = FOOTER_MODE_TAGS[tag];
  return content.split('\n').some(raw => {
    const line = raw.trimEnd();
    if (!MODE_TAG_LINE_MATCHERS.some(matcher => matcher.test(line))) {
      return false;
    }
    let tail = line.replace(TAG_LINE_HEAD, '');
    for (const routeTag of Object.values(FOOTER_ROUTE_TAGS)) {
      tail = tail.replaceAll(routeTag, '');
    }
    return tail.split(/ · | /).some(token => token === word || token === emoji);
  });
}
