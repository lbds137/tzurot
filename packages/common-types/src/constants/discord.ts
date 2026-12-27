/**
 * Discord Constants
 *
 * Discord API limits, colors, and text truncation limits.
 */

import { CONFIG_NAME_MAX_LENGTH } from './ai.js';
import {
  FOOTER_BOTH_MODELS_SUFFIX,
  FOOTER_BOTH_ROUTES_SUFFIX,
  FOOTER_FAILED_JOINERS,
  FOOTER_LABELS,
  FOOTER_MODE_ENDED_ENTRIES,
  FOOTER_MODEL_URL_ORIGINS,
  FOOTER_MODE_TAGS,
  FOOTER_MODE_TAG_ORDER,
  FOOTER_ROUTE_NAMES,
  FOOTER_SEPARATOR,
  FOOTER_TRANSCRIPT_PREFIX,
  FOOTER_UNAVAILABLE,
  FOOTER_ZAI_ROUTE_PREFIX,
  PRESET_NOTICE_TEMPLATES,
  escapeFooterRegex,
  footerReasonPhrases,
} from './footerVocabulary.js';
import { STT_PROVIDERS, sttProviderInfoUrl } from '../types/sttProvider.js';

/**
 * Text truncation and preview limits
 */
export const TEXT_LIMITS = {
  /** Characters for log message previews */
  LOG_PREVIEW: 150,
  /** Characters for persona preview in logs */
  LOG_PERSONA_PREVIEW: 100,
  /** Character limit before truncating full prompt in logs */
  LOG_FULL_PROMPT: 2000,
  /** Summary truncation in admin commands */
  ADMIN_SUMMARY_TRUNCATE: 1000,
  /** Discord embed field character limit */
  DISCORD_EMBED_FIELD: 1024,
  /** Short preview for personality cards (200 chars) */
  PERSONALITY_PREVIEW: 200,
  /** Medium preview for referenced messages (500 chars) */
  REFERENCE_PREVIEW: 500,
  /** Max characters for deduplicated reference stub content before truncation */
  DEDUP_STUB_CONTENT: 100,
  /** Suffix appended when text is truncated (ellipsis + note) */
  TRUNCATION_SUFFIX: '…\n\n_(truncated)_',
} as const;

/**
 * Character view truncation limits
 *
 * These limits are used when displaying character details in paginated embeds.
 * Each field type has a different limit based on typical content length.
 */
export const CHARACTER_VIEW_LIMITS = {
  /** Short fields like age - concise single value */
  SHORT: 200,
  /** Medium fields like tone, appearance, likes, dislikes - brief descriptions */
  MEDIUM: 500,
  /** Long fields like conversational goals/examples, error messages - detailed content */
  LONG: 800,
} as const;

/**
 * Longest character reply the "Edit Response" modal accepts.
 *
 * Discord caps a modal paragraph text input at 4000 characters, and the
 * gateway's edit schema enforces the same bound, so the bot and the gateway
 * agree on one limit instead of each carrying a copy.
 */
export const EDIT_RESPONSE_MAX_CONTENT_LENGTH = 4000;

/**
 * Discord API limits and constraints
 */
export const DISCORD_LIMITS = {
  /** Discord's bot/webhook message content character limit (Nitro-independent —
   *  a Nitro subscription raises what a HUMAN may type, never what the API
   *  accepts from a bot). The chunk budget every sender splits against. */
  MESSAGE_LENGTH: 2000,
  /** Discord embed description character limit */
  EMBED_DESCRIPTION: 4096,
  /** Discord embed field value character limit */
  EMBED_FIELD: 1024,
  /** Discord embed title character limit */
  EMBED_TITLE: 256,
  /** Discord embed field NAME character limit */
  EMBED_FIELD_NAME: 256,
  /** Discord embed footer text character limit */
  EMBED_FOOTER: 2048,
  /** Maximum avatar file size (10MB) */
  AVATAR_SIZE: 10 * 1024 * 1024,
  /** Maximum webhook cache size */
  WEBHOOK_CACHE_SIZE: 100,
  /** Maximum number of autocomplete choices Discord allows */
  AUTOCOMPLETE_MAX_CHOICES: 25,
  /** Discord's per-choice character limit for an autocomplete choice name/value;
   *  an autocompleted string option reuses it as its max length so typed values
   *  can always be offered back as a choice. */
  AUTOCOMPLETE_CHOICE_MAX_LENGTH: 100,
  /** Discord's component customId character limit (buttons, select menus, modals) */
  CUSTOM_ID_MAX_LENGTH: 100,
  /** Maximum length for modal text input (paragraph style) */
  MODAL_INPUT_MAX_LENGTH: 4000,
  /** Max `message` option length on the `/chat`-family commands — Nitro's max
   *  message length, so a Nitro user can hand a character everything they could
   *  have typed by hand. Deliverable despite exceeding MESSAGE_LENGTH because
   *  the channel echo is chunked at send time (characterTurn.ts). Distinct from
   *  MODAL_INPUT_MAX_LENGTH: same number, unrelated surface. */
  CHAT_MESSAGE_INPUT_MAX_LENGTH: 4000,
  /** Maximum length for short paragraph fields (traits, tone, error message) */
  SHORT_PARAGRAPH_MAX_LENGTH: 1000,
  /** Maximum length for a personality slug (mirrors slugSchema's .max in personality.ts; edit-modal caps must match to avoid a 400) */
  SLUG_MAX_LENGTH: 50,
  /** Discord modal title character limit */
  MODAL_TITLE_MAX_LENGTH: 45,
  /** Safe length for dynamic content in modal title (accounting for prefix like "Persona for ") */
  MODAL_TITLE_DYNAMIC_CONTENT: 30,
  /** Timeout for button collector interactions (30 seconds) */
  BUTTON_COLLECTOR_TIMEOUT: 30000,
  /** Maximum file upload size for non-Nitro servers (8 MiB — binary units, matches constant) */
  FILE_UPLOAD_MAX_BYTES: 8 * 1024 * 1024,
} as const;

/**
 * Gateway API timeout constants for Discord interactions.
 *
 * Discord requires autocomplete responses within 3 seconds.
 * After deferral (deferReply), we have up to 15 minutes.
 * These timeouts are for gateway API calls that must complete
 * within Discord's interaction windows.
 *
 * Read/write policy: reads default to DEFERRED (10s) — almost every read is
 * invoked post-defer, so the tight AUTOCOMPLETE budget is opt-in (only for the
 * few autocomplete-invoked routes, guarded in the clients package's
 * manifest.test.ts). Mutations (POST/PUT/PATCH/DELETE) get WRITE — they can run
 * validation + multi-table transactions + cache-invalidation cascades, which
 * legitimately exceed the read budgets. The transport (see `callGateway`)
 * applies these method-aware defaults when a route declares no timeout, so a
 * route can't silently inherit a too-short budget. BULK_OPERATION is the
 * explicit ceiling for batched external-API ops.
 */
export const GATEWAY_TIMEOUTS = {
  /** Timeout for autocomplete handlers (Discord 3s limit) */
  AUTOCOMPLETE: 2500,
  /** Timeout for deferred operations (post-deferReply).
   *  10s is generous for warmed DB connections — the api-gateway now calls
   *  prisma.$connect() at startup to eliminate cold-start latency. */
  DEFERRED: 10000,
  /** Default for mutations (POST/PUT/PATCH/DELETE). Writes can touch validation +
   *  multi-table transactions + cache-invalidation cascades; 20s absorbs that
   *  without falsely aborting a slow-but-succeeding write (the failure mode
   *  behind the llm-config PUT timeouts). Still well within the 15-min
   *  post-defer window. Applied automatically by the transport for write
   *  methods that declare no explicit timeout. */
  WRITE: 20_000,
  /** Extended timeout for bulk operations (e.g., clearing all cloned voices).
   *  These involve multiple sequential/batched external API calls. */
  BULK_OPERATION: 30_000,
  /** Data-scaled owner maintenance sync (db-sync, cleanup): duration grows
   *  with table size — a fact-carrying db-sync exceeded BULK_OPERATION and
   *  succeeded AFTER the client aborted (false-failure UX). 5 min sits well
   *  inside Discord's 15-min deferred-interaction window, and verified
   *  client-binding: the gateway sets no server timeouts (Node leaves
   *  in-flight response duration unlimited by default) and bot→gateway
   *  rides the Railway-INTERNAL domain, bypassing the public edge proxy.
   *  Owner decision: raise now; the async-job refactor is filed with a
   *  promote-when trigger (sync past ~2 min) rather than improvised. */
  LONG_SYNC: 300_000,
  /** Client timeout for a route whose handler makes synchronous external-provider
   *  calls — sequential or parallel; what matters is the worst-case internal
   *  budget, not the call count (`listVoices` fans out to two providers in
   *  parallel, so its ceiling is the slowest single call, not their sum).
   *  Used by key validation, voice-provider list.
   *  Must exceed the handler's internal call budget (the VALIDATION_TIMEOUTS.* —
   *  ≤30s today) plus auth/provisioning/DB/network overhead, so the client
   *  outwaits the gateway instead of aborting while it's still succeeding. Pair
   *  with a route's `externalCallBudgetMs`; the manifest test enforces the gap. */
  EXTERNAL_PROVIDER: 40_000,
  /** Bot-client wall for the Edit Response / reroll TTS-regeneration long-poll. The
   *  gateway handler waits on the TTS BullMQ job for up to TIMEOUTS.JOB_WAIT
   *  (600s, common-types/constants/timing); TTS's own worst case is
   *  TTS_MAX_TOTAL_MS (300s) plus queue wait, so the client budget sits well
   *  above the synthesis ceiling but stays UNDER JOB_WAIT, mirroring the
   *  STT_GATEWAY rationale (constants/timing.ts): the gateway keeps the job
   *  alive slightly longer than the bot waits, so on a real hang the bot
   *  surfaces its "couldn't be regenerated" notice first. */
  TTS_REGENERATE: 540_000,
} as const;

/**
 * Discord brand colors (hex values)
 */
export const DISCORD_COLORS = {
  /** Discord Blurple (brand color) */
  BLURPLE: 0x5865f2,
  /** Success (green) */
  SUCCESS: 0x00ff00,
  /** Warning (orange) */
  WARNING: 0xffa500,
  /** Error (red) */
  ERROR: 0xff0000,
} as const;

/**
 * Discord mention patterns and limits
 */
export const DISCORD_MENTIONS = {
  /**
   * Regex pattern string for Discord user mentions
   * Matches both <@123456> and <@!123456> (nickname indicator) formats
   * Use with 'g' flag for global matching: new RegExp(DISCORD_MENTIONS.USER_PATTERN, 'g')
   */
  USER_PATTERN: '<@!?(\\d+)>',
  /**
   * Regex pattern string for Discord channel mentions
   * Matches <#123456> format
   * Use with 'g' flag for global matching: new RegExp(DISCORD_MENTIONS.CHANNEL_PATTERN, 'g')
   */
  CHANNEL_PATTERN: '<#(\\d+)>',
  /**
   * Regex pattern string for Discord role mentions
   * Matches <@&123456> format
   * Use with 'g' flag for global matching: new RegExp(DISCORD_MENTIONS.ROLE_PATTERN, 'g')
   */
  ROLE_PATTERN: '<@&(\\d+)>',
  /**
   * Regex pattern string matching ANY single Discord mention — user (with or
   * without nickname-bang), role, or channel — plus the text-rendered `@name`
   * form. Use when you want to detect or strip mentions regardless of type,
   * e.g., to skip leading mentions in content before comparing text.
   *
   * No anchors, no capture groups — compose for specific needs (anchor with
   * `^` for leading-only, add `g` flag for global scan, etc.).
   *
   * Note on text-form breadth: `@\S+` intentionally matches `@everyone`,
   * `@here`, and any `@word` token, not just rendered username mentions.
   * For the leading-strip use cases this is correct — all of those belong
   * in the "mention prefix to skip" bucket.
   */
  ANY_PATTERN: '(?:@\\S+|<@!?\\d+>|<@&\\d+>|<#\\d+>)',
  /** Maximum user mentions to process per message (DoS prevention) */
  MAX_PER_MESSAGE: 10,
  /** Maximum channel mentions to process per message (DoS prevention) */
  MAX_CHANNELS_PER_MESSAGE: 5,
  /** Maximum role mentions to process per message (DoS prevention) */
  MAX_ROLES_PER_MESSAGE: 5,
  /** Placeholder text for unresolvable channel mentions */
  UNKNOWN_CHANNEL_PLACEHOLDER: '#unknown-channel',
  /** Placeholder text for unresolvable role mentions */
  UNKNOWN_ROLE_PLACEHOLDER: '@unknown-role',
} as const;

/**
 * Discord Snowflake ID validation
 *
 * Discord IDs (snowflakes) are unsigned 64-bit integers represented as
 * strings: 17-19 digits today (growing over time as timestamps increase),
 * and never more than 20 digits (the string length of u64::MAX). The regex
 * bounds LENGTH only — a 20-digit string above u64::MAX still matches; a
 * value-level check isn't worth the string-compare it would take. THE
 * canonical range — the API-schema validator (`DiscordSnowflakeSchema`)
 * derives from this pattern, the `personas_name_not_snowflake` DB CHECK
 * mirrors it, and the user-provisioning write guard enforces it, so a
 * second, narrower copy would silently refuse ids the HTTP boundary accepts.
 * Examples: "123456789012345678", "1234567890123456789"
 */
export const DISCORD_SNOWFLAKE = {
  /**
   * Unanchored 17-20 digit source fragment for composing larger patterns
   * (mention tokens, message links). Use PATTERN for whole-string validation.
   */
  SOURCE: String.raw`\d{17,20}`,

  /**
   * Regex pattern for validating Discord snowflake IDs
   * Matches 17-20 digit numeric strings (the anchored form of SOURCE —
   * keep the two in sync)
   */
  PATTERN: /^\d{17,20}$/,

  /**
   * Minimum length of a Discord snowflake ID
   */
  MIN_LENGTH: 17,

  /**
   * Maximum length of a Discord snowflake ID (the string length of u64::MAX)
   */
  MAX_LENGTH: 20,
} as const;

/**
 * Validate a Discord snowflake ID
 * @param id - The ID to validate
 * @returns true if valid Discord snowflake format
 */
export function isValidDiscordId(id: string): boolean {
  return DISCORD_SNOWFLAKE.PATTERN.test(id);
}

/**
 * Filter array to only valid Discord IDs
 * @param ids - Array of potential IDs
 * @returns Array of valid Discord snowflake IDs
 */
export function filterValidDiscordIds(ids: string[]): string[] {
  return ids.filter(isValidDiscordId);
}

/**
 * AI Provider choices for Discord slash commands
 *
 * OpenRouter: LLM chat/generation (access to all AI models)
 * ElevenLabs: Premium voice synthesis and cloning (BYOK)
 * Z.AI Coding Plan: GLM-family direct routing for users with a coding-plan
 *   subscription; users without a key auto-fall through to OpenRouter via
 *   ProviderRouter (see services/ai-worker/src/services/ProviderRouter.ts).
 *
 * These are the choices displayed in /settings apikey commands.
 */
export const DISCORD_PROVIDER_CHOICES = [
  { name: 'OpenRouter', value: 'openrouter' },
  { name: 'ElevenLabs (Voice)', value: 'elevenlabs' },
  { name: 'Z.AI Coding Plan', value: 'zai-coding' },
  { name: 'Mistral (Voxtral TTS/STT)', value: 'mistral' },
] as const;

/**
 * Strip the delimiters that build a markdown link or an angle-bracket URL.
 *
 * Model and provider ids look catalog-derived but are NOT: both are free-text
 * modal inputs on the `/preset` dashboard (`model` maxLength 255, `provider`
 * 50), validated for length only. Discord-parsed text that renders other free
 * text must strip these first, or a user-chosen id like
 * `[Free Nitro](http://evil.example)` renders as a live masked link. Model and
 * provider ids go through {@link sanitizeModelIdForDisplay} instead, which also
 * removes the scheme separator a bare URL needs to auto-link.
 *
 * CAN return '' from a non-empty input (`'()'` strips to nothing), and an
 * empty Discord embed field value throws at build time — so a caller
 * rendering this into a field must skip the field rather than emit the empty
 * result. Pinned by a case in `discord.test.ts`.
 *
 * Exported because bot-client's inspect and owner-channel embeds render the
 * upstream provider name and other non-model values through it.
 */
export function stripMarkdownDelimiters(value: string): string {
  return value.replace(/[[\]()<>]/g, '');
}

/** Everything outside a provider model id's characters, plus the space, so a typed id with spaces still reads as typed. */
const MODEL_ID_DISALLOWED_CHARS = /[^A-Za-z0-9 /._:~@+-]/g;
/** A scheme separator. Not verified: from memory, Discord needs one to auto-link a bare URL. */
const URL_SCHEME_SEPARATOR = /:\/+/g;
/** An invite or gift path. Not verified: from memory, Discord links these with no scheme. */
const DISCORD_INVITE_PATH = /discord(?:app)?\.(?:gg|gift|com\/invite)\//gi;

/** Runs of whitespace or Unicode control characters (newlines included). */
const WHITESPACE_OR_CONTROL_RUN = /[\s\p{Cc}]+/gu;
/** Discord inline formatting delimiters escaped when rendering a preset name. */
const PRESET_NAME_MARKDOWN_ESCAPE = /[\\`*_~|]/g;

/** Repeatedly remove URL scheme separators and Discord invite/gift paths until fixed. */
function stripUrlSchemesAndInvites(value: string): string {
  let result = value;
  let previous: string;
  do {
    previous = result;
    result = result.replace(URL_SCHEME_SEPARATOR, ':').replace(DISCORD_INVITE_PATH, '');
  } while (result !== previous);
  return result;
}

/** Cap a string at `maxLength` UTF-16 code units without splitting a surrogate pair. */
function capWithoutSplittingSurrogate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  const lastCode = value.charCodeAt(maxLength - 1);
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxLength - 1 : maxLength;
  return value.slice(0, end);
}

/**
 * Sanitize a model id for rendering in Discord text, where a bare URL would
 * auto-link and a free-text id could disguise a link as our own footer. Removes
 * every character outside a model id's alphabet, which covers the markdown
 * delimiters and backslash escapes, then repeats until no link shape is left, so
 * a removal cannot join the pieces of a new one. Render only: comparisons keep
 * the raw id. It also serves provider ids, which are free text from the same
 * modal. The result can be empty, as with `stripMarkdownDelimiters`.
 */
export function sanitizeModelIdForDisplay(value: string): string {
  return stripUrlSchemesAndInvites(value.replace(MODEL_ID_DISALLOWED_CHARS, ''));
}

/** Shared sanitizer for user-facing display labels inside Discord footer lines. */
function sanitizeDisplayLabel(name: string, maxLength: number, fallback: string): string {
  const collapsed = name.replace(WHITESPACE_OR_CONTROL_RUN, ' ');
  const stripped = stripUrlSchemesAndInvites(stripMarkdownDelimiters(collapsed)).trim();
  const capped = capWithoutSplittingSurrogate(stripped, maxLength);
  const escaped = capped.replace(PRESET_NAME_MARKDOWN_ESCAPE, '\\$&');
  return escaped.length > 0 ? escaped : fallback;
}

/**
 * Sanitize a user-chosen preset name for rendering inside a Discord footer line.
 * Keeps non-ASCII letters and emoji while preventing multi-line breakout, masked
 * or bare links, invite links, and inline markdown formatting. An input that
 * collapses to empty renders as `unnamed`.
 */
export function sanitizePresetNameForDisplay(name: string): string {
  return sanitizeDisplayLabel(name, CONFIG_NAME_MAX_LENGTH, 'unnamed');
}

/**
 * Sanitize a character display name for rendering inside a Discord footer line.
 * Keeps non-ASCII letters and emoji while preventing multi-line breakout, masked
 * or bare links, invite links, and inline markdown formatting. An input that
 * collapses to empty renders as `this character`.
 */
export function sanitizeCharacterNameForDisplay(name: string): string {
  return sanitizeDisplayLabel(name, CONFIG_NAME_MAX_LENGTH, 'this character');
}

/**
 * Wrap free text in an inline code span so it renders inert on Discord.
 *
 * Markdown link and angle-bracket delimiters do not render inside an inline
 * code span, so wrapping the content makes it inert while diagnostic
 * punctuation such as `expected (a), got (b)` survives byte-for-byte.
 * Stripping the delimiters (as `stripMarkdownDelimiters` does) would destroy
 * that diagnostic, which is why this function wraps instead.
 *
 * Backticks in the content are removed before wrapping, because a backtick
 * in the content could terminate the span early. A content-sized backtick
 * run (CommonMark's usual answer to "content contains a backtick") was
 * rejected: it requires space-padding when the content starts or ends with
 * a backtick, which is more edge surface than the fidelity is worth —
 * provider error strings essentially never carry backticks, and when they
 * do, the backtick itself is not the diagnostic.
 *
 * Unlike `stripMarkdownDelimiters`, this function's return value is NEVER
 * empty, for any input including `''` — the two wrapping backticks are
 * always present. Pinned by a case in `discord.test.ts`.
 *
 * Newlines (CR, LF, CRLF) in the content are also collapsed to a single
 * space before wrapping. An inline code span dies at a newline in Markdown
 * (see `codeSpanDetection.ts`, which models this same property for its own
 * scanning purposes), so a newline inside the content would terminate the
 * span early and let anything after it — e.g. a masked link — render live,
 * defeating the whole point of this helper. Each call site feeds this a
 * one-line diagnostic already truncated to 200 characters (the /inspect
 * error message and finish reason), so collapsing to one line costs no
 * information there; a fenced code block was considered and rejected as
 * having the wrong visual weight in an embed field.
 *
 * Exported for the same reason as `stripMarkdownDelimiters`: the surface
 * that needs this (rendering free text into a Discord-parsed field) may have
 * more than one call site.
 */
export function toInertCodeSpan(value: string): string {
  return `\`${value.replace(/`/g, '').replace(/\r\n|\r|\n/g, ' ')}\``;
}

/** Every mode tag as a regex alternation, word and emoji forms. */
const MODE_TAG_ALTERNATION = FOOTER_MODE_TAG_ORDER.map(tag => FOOTER_MODE_TAGS[tag])
  .flatMap(({ word, emoji }) => [word, emoji])
  .map(escapeFooterRegex)
  .join('|');

/** Every reason phrase as a regex alternation, longest first. */
const REASON_ALTERNATION = footerReasonPhrases().map(escapeFooterRegex).join('|');

/** Ordered pairs of distinct escaped route names (`a !== b`) for two-route `Failed:` lines. */
const FOOTER_ROUTE_DISPLAY_LIST = Object.values(FOOTER_ROUTE_NAMES);
const DISTINCT_ROUTE_PAIRS: readonly (readonly [string, string])[] =
  FOOTER_ROUTE_DISPLAY_LIST.flatMap(a =>
    FOOTER_ROUTE_DISPLAY_LIST.filter(b => b !== a).map(
      b => [escapeFooterRegex(a), escapeFooterRegex(b)] as const
    )
  );

/** Two-route differing-reason arm: `<routeA> <reason>, <routeB> <reason>` (distinct routes only). */
const FAILED_TWO_ROUTE_REASONS = DISTINCT_ROUTE_PAIRS.map(
  ([a, b]) =>
    `${a}${escapeFooterRegex(FOOTER_FAILED_JOINERS.reason)}(?:${REASON_ALTERNATION})${escapeFooterRegex(FOOTER_FAILED_JOINERS.comma)}${b}${escapeFooterRegex(FOOTER_FAILED_JOINERS.reason)}(?:${REASON_ALTERNATION})`
).join('|');

/** Optional single-reason tails: `, both routes`, `, both models`, or ` on <routeA> and <routeB>`. */
const FAILED_SINGLE_REASON_TAIL = [
  escapeFooterRegex(FOOTER_BOTH_ROUTES_SUFFIX),
  escapeFooterRegex(FOOTER_BOTH_MODELS_SUFFIX),
  `${escapeFooterRegex(FOOTER_FAILED_JOINERS.on)}(?:${DISTINCT_ROUTE_PAIRS.map(
    ([a, b]) => `${a}${escapeFooterRegex(FOOTER_FAILED_JOINERS.and)}${b}`
  ).join('|')})`,
].join('|');

/** A footer line ends at a newline (CR tolerated) or the end of the text. */
const LINE_END = '(?=\\r?\\n|$)';

/** One mode tag, then more joined by the separator or (compact emoji) a space. */
const MODE_TAG_RUN = `(?:${MODE_TAG_ALTERNATION})(?:(?:${escapeFooterRegex(FOOTER_SEPARATOR)}| )(?:${MODE_TAG_ALTERNATION}))*`;

/** Known model-info URL origins for the bare-link arm of `BOT_FOOTER_PATTERNS.MODEL`. */
const MODEL_URL_ORIGINS = FOOTER_MODEL_URL_ORIGINS.map(escapeFooterRegex).join('|');

/** Canonical info URLs for every STT provider, bounding `BOT_FOOTER_PATTERNS.TRANSCRIPT`. */
const TRANSCRIPT_INFO_URLS = STT_PROVIDERS.map(p => escapeFooterRegex(sttProviderInfoUrl(p))).join(
  '|'
);

/** Each privacy-mode ended prefix paired ONLY with its valid outcome suffixes. */
const MODE_ENDED_ALTERNATION = Object.values(FOOTER_MODE_ENDED_ENTRIES)
  .map(({ prefix, suffixes }) => {
    const suffixAlt = suffixes.map(escapeFooterRegex).join('|');
    return `${escapeFooterRegex(prefix)}[^\\n]+ ended <t:\\d+:R>\\. (?:${suffixAlt})`;
  })
  .join('|');

/** Each one-time preset-change notice prefix paired with its fixed suffix. */
const PRESET_NOTICE_ALTERNATION = Object.values(PRESET_NOTICE_TEMPLATES)
  .map(({ prefix, suffix }) => `${escapeFooterRegex(prefix)}[^\\n]+${escapeFooterRegex(suffix)}`)
  .join('|');

/**
 * Bot-added footer patterns for Discord messages.
 *
 * The bot appends footer lines to Discord messages (model line, mode line,
 * fallback / failure notices). These are for display only and should NOT be
 * stored in the database.
 *
 * IMPORTANT: These patterns must match ONLY our bot-added footers, not
 * user content. Users can legitimately use `-#` for small text formatting.
 * The current-format patterns (MODE, FALLBACK, FAILED) are generated from the
 * closed vocabulary in `footerVocabulary.ts` — the same tables the builder in
 * `footerLines.ts` composes from — so a user's own `-# Mode: whatever` line
 * survives, and a footer word cannot be added to the builder without the pattern
 * learning it. Bounded caveat: a user line built entirely from
 * vocabulary words (`-# Mode: free`, `-# Mode: late · fresh`) does strip —
 * the same accepted-widening class as MODEL/FALLBACK, and the cost when it
 * fires is the author's own text, not a cross-user effect.
 *
 * Patterns for formats the bot no longer writes are KEPT: channel history
 * still holds them, and a stale pattern does not fail loudly — it silently
 * leaves footers in the history fed back to the model.
 *
 * Patterns use (?:^|\n) to match:
 * - Inline footers: "content\n-# [model](<url>)" (newline before footer)
 * - Standalone footers: "-# [model](<url>)" (entire message is footer)
 *
 * Used by:
 * - stripBotFooters (utils/discord.ts): Utility function to remove footers
 * - DiscordChannelFetcher: Strips footers during opportunistic sync
 * - ai-worker crossTurnDetection.ts and RetryDecisionHelper.ts: strip before
 *   similarity comparison, so a footer never counts as response text
 * - extractForwardedContentForPrompt (bot-client forwardedMessageUtils.ts):
 *   strips footers from a forwarded snapshot before it reaches the LLM prompt
 * - SnapshotFormatter.formatSnapshot (bot-client): calls stripBotFooters
 *   DIRECTLY rather than via the accessor above — it runs once per snapshot,
 *   while the accessor reads only the first
 * - bot-client editResponse/footer.ts: derives whole-line matchers from this
 *   table to carry a footer across an edit
 *
 * Owner-only `-# Voice:` TTS notice lines are matched only in their FIXED
 * shape — the collapsed multi-notice count (`VOICE_NOTICES`); the single-notice
 * line's text is free-form and stays deliberately absent, as is the `-# ⚠️`
 * notice line: the edit flow recognizes those by prefix.
 */
export const BOT_FOOTER_PATTERNS = {
  /**
   * Model line, plus any same-line tail. The current line is
   * `[<served>](<url>) · <tags>` where `<url>` starts with one of
   * {@link FOOTER_MODEL_URL_ORIGINS}; legacy lines carried a `Model: ` label
   * (matching any URL), used ` • ` before their tail, and could carry a
   * `<from> → ` swap prefix or a ` (<reason>)` after the link. The tail is
   * bounded to the footer line (`[^\n]+`).
   *
   * ACCEPTED WIDENING, against this block's "match ONLY our bot-added footers"
   * rule above: both prompt-history stripping (`stripBotFooters`) AND Edit
   * Response / Reroll footer splitting (`editResponse/footer.ts`) consume this
   * pattern. Scoping the bare-link arm to {@link FOOTER_MODEL_URL_ORIGINS} keeps
   * character-authored trailing subtext citations to unrelated hosts intact in
   * both history and editable replies. The remaining widening is the generic tail
   * after ` · ` or ` • `, the optional legacy swap prefix (`[^\n[]*→ `), and a
   * user- or character-authored subtext link pointing at one of
   * {@link FOOTER_MODEL_URL_ORIGINS} — the cost when it fires is the author's
   * own line, not any cross-user effect.
   */
  MODEL: new RegExp(
    `(?:^|\\n)-# (?:Model: (?:[^\\n[]*→ )?\\[[^\\]]+\\]\\(<[^>]+>\\)|\\[[^\\]]+\\]\\(<(?:${MODEL_URL_ORIGINS})[^>]+>\\))(?: \\([^()\\n]*\\))?(?:(?: • | · )[^\\n]+)?`,
    'g'
  ),
  /** Mode-only line, shown when the model line is hidden: `Mode: 🌱 👻` / `Mode: fresh · incognito`. */
  MODE: new RegExp(`(?:^|\\n)-# ${FOOTER_LABELS.mode}: ${MODE_TAG_RUN}${LINE_END}`, 'g'),
  /**
   * Swap notice: `Fallback: [z.ai ]<reason>`, or `Fallback: <model> unavailable`
   * where the model segment is a sanitized id (the `sanitizeModelIdForDisplay`
   * alphabet, so never a link).
   *
   * ACCEPTED WIDENING, same class as MODEL: the sanitized-id alphabet includes
   * the space (real footers carry spaced model names — `sanitizeModelIdForDisplay`
   * keeps them), so a user-authored small-text line shaped like
   * `-# Fallback: the plan B route is unavailable` strips too — the whole line
   * matches the `<model> unavailable` arm. Dropping the space from the class
   * would leave real spaced model names in the history fed back to the model,
   * so the borrowed-prose cost is taken deliberately.
   */
  FALLBACK: new RegExp(
    `(?:^|\\n)-# ${FOOTER_LABELS.fallback}: (?:(?:${escapeFooterRegex(FOOTER_ZAI_ROUTE_PREFIX)})?(?:${REASON_ALTERNATION})|[A-Za-z0-9 /._:~@+-]+ ${FOOTER_UNAVAILABLE})${LINE_END}`,
    'g'
  ),
  /**
   * Failure notice: `Failed: <routeA> <reason>, <routeB> <reason>`,
   * `Failed: <reason> on <routeA> and <routeB>`, or
   * `Failed: <reason>[, both models|, both routes]`, each with an optional
   * ` · ref <id>` tail. Accepts only distinct route pairs from
   * {@link FOOTER_ROUTE_NAMES} (in either order) and keeps `, both routes` for
   * missing-category fallbacks and historical lines.
   */
  FAILED: new RegExp(
    `(?:^|\\n)-# ${FOOTER_LABELS.failed}: (?:(?:${FAILED_TWO_ROUTE_REASONS})|(?:${REASON_ALTERNATION})(?:${FAILED_SINGLE_REASON_TAIL})?)(?:${escapeFooterRegex(FOOTER_SEPARATOR)}ref [A-Za-z0-9_-]+)?${LINE_END}`,
    'g'
  ),
  /**
   * Privacy-mode ended notice (`-# <prefix><character> ended <t:UNIX:R>. <suffix>`).
   * Pairs each emoji/label prefix ONLY with its valid outcome suffixes from
   * {@link FOOTER_MODE_ENDED_ENTRIES}.
   */
  MODE_ENDED: new RegExp(`(?:^|\\n)-# (?:${MODE_ENDED_ALTERNATION})${LINE_END}`, 'g'),
  /**
   * One-time preset-change notice, generated from
   * {@link PRESET_NOTICE_TEMPLATES}.
   */
  PRESET_NOTICE: new RegExp(`(?:^|\\n)-# (?:${PRESET_NOTICE_ALTERNATION})${LINE_END}`, 'g'),
  /**
   * Transcription attribution: `via [<provider>](<url>)` (bot-client
   * VoiceTranscriptionService). Scoped to canonical STT provider info URLs
   * from `STT_PROVIDERS` so character-authored trailing citations like
   * `-# via [Wikipedia](<https://en.wikipedia.org/...>)` stay intact in both
   * prompt history and Edit Response / Reroll.
   */
  TRANSCRIPT: new RegExp(
    `(?:^|\\n)-# ${FOOTER_TRANSCRIPT_PREFIX} \\[[^\\]]+\\]\\(<(?:${TRANSCRIPT_INFO_URLS})>\\)`,
    'g'
  ),
  /** Legacy guest mode notice (replaced by the `free` tag). */
  GUEST_MODE: /(?:^|\n)-# 🆓 Using free model \(no API key required\)/g,
  /**
   * Owner-only collapsed voice notice: `Voice: <N> notices · /inspect`
   * (bot-client `responseFooter.ts` `buildOwnerOnlyVoiceLine`). The single-
   * notice line's text is free-form and stays deliberately unmatched — see the
   * block note below.
   */
  VOICE_NOTICES: new RegExp(
    `(?:^|\\n)-# ${FOOTER_LABELS.voice}: \\d+ notices(?:${escapeFooterRegex(FOOTER_SEPARATOR)}/inspect)?${LINE_END}`,
    'g'
  ),
  /** Legacy standalone auto-response indicator (replaced by the `auto-reply` tag). */
  AUTO_RESPONSE: /(?:^|\n)-# 📍 auto-response/g,
  /** Legacy fresh mode indicator (replaced by the `fresh` tag). */
  FRESH_MODE: /(?:^|\n)-# 🌱 Fresh Mode • Memories not being used/g,
  /**
   * Pre-rename fresh-mode indicator ("Focus Mode"). Messages sent before the
   * rename still carry this footer in channel history, so it must keep being
   * stripped when history is fed back to the model.
   */
  LEGACY_FOCUS_MODE: /(?:^|\n)-# 🔒 Focus Mode • LTM retrieval disabled/g,
  /** Legacy incognito mode indicator (replaced by the `incognito` tag). */
  INCOGNITO_MODE: /(?:^|\n)-# 👻 Incognito Mode • Memories not being saved/g,
  /** Legacy transcription attribution (`Transcript: [<name>](<url>)`, replaced by `via [<name>](<url>)`). */
  LEGACY_TRANSCRIPT: /(?:^|\n)-# Transcript: \[[^\]]+\]\(<[^>]+>\)/g,
  /** Legacy transcription attribution (`Transcribed by [<name>](<url>)`, replaced by `via [<name>](<url>)`). */
  TRANSCRIBED: /(?:^|\n)-# Transcribed by \[[^\]]+\]\(<[^>]+>\)/g,
  /**
   * Legacy piggyback unavailability sentence (replaced by FALLBACK's
   * `<model> unavailable` form). The model segment holds no `[ ] ( ) < >`.
   * ACCEPTED WIDENING, same class as MODEL: a user-authored small-text line
   * ending with the exact fixed suffix also strips.
   */
  PIGGYBACK_NOTE:
    /(?:^|\n)-# [^\n[\]()<>]* is temporarily unavailable, so a fallback free model answered\./g,
  /**
   * Legacy late-reply notice, which was PREPENDED to the reply text (replaced
   * by the `late` tag). Strips with the blank line that followed it.
   */
  LEGACY_LATE_NOTICE: /(?:^|\n)-# ⏰ This reply took longer than expected to generate\.(?:\n\n)?/g,
} as const;

/**
 * Most Discord messages one stored reply may span (the `discordMessageIds`
 * list bound the history commit routes accept).
 */
export const MAX_REPLY_CHUNKS = 20;

/**
 * Longest reply text a reroll commit accepts. Reroll text comes from the model,
 * not a modal, so it is bound by what the chunk plan can deliver inside
 * `MAX_REPLY_CHUNKS` messages: the chunk budget (`DISCORD_LIMITS.MESSAGE_LENGTH`)
 * times the chunk cap, less two chunks of slack for the splitter's boundary
 * choices, a DM prefix and the footer. Not verified: the splitter can emit
 * chunks shorter than the budget, so the bot also checks the real chunk count
 * before it edits Discord.
 */
export const REROLL_MAX_CONTENT_LENGTH = (MAX_REPLY_CHUNKS - 2) * DISCORD_LIMITS.MESSAGE_LENGTH;

/**
 * Longest reasoning trace a reroll commit accepts. No other path caps a stored
 * trace (the worker keeps whatever the model emitted), so this is a
 * body-size bound, not a policy: generous, but finite.
 */
export const REROLL_MAX_THINKING_LENGTH = 200_000;
