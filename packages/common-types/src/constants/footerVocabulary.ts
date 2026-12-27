/**
 * Response footer vocabulary.
 *
 * The closed set of words, emoji and reasons the response footer may render,
 * kept apart from the builder (`footerLines.ts`) so the strip patterns in
 * `discord.ts` can be generated from the SAME tables the builder composes
 * from. A footer word added here reaches both the builder and the strip
 * patterns at once; a word the builder renders but the patterns do not know
 * would silently leave footer text in the history fed back to the model.
 *
 * This module imports nothing from `discord.ts`, so `discord.ts` can import it
 * without a cycle.
 */

import { AIProvider } from './ai.js';
import { type QuotaFallbackCategoryValue } from './error.js';

/**
 * The per-user / per-character footer style setting values.
 * - `compact` (default): mode tags render as emoji, reasons stay words.
 * - `words`: every tag spelled out; the accessible form.
 * - `off`: the model line is suppressed; notice lines (fallback, failure,
 *   modes) still render, in the compact form.
 */
export const FOOTER_STYLES = ['compact', 'words', 'off'] as const;

/** One footer style value. */
export type FooterStyle = (typeof FOOTER_STYLES)[number];

/** The footer style a user gets with no setting at any cascade tier. */
export const DEFAULT_FOOTER_STYLE: FooterStyle = 'compact';

/** Separator between footer segments. */
export const FOOTER_SEPARATOR = ' · ';

/**
 * Mode tags — the per-turn modes a reply ran under. Rendered as words in the
 * `words` style and as the emoji in the `compact` style, in this order.
 *
 * Each service carries its own copy of this vocabulary, so a new tag must be
 * readable by every service one release before the builder writes it.
 * Readers (the strip patterns and footer readers) recognise every tag here;
 * the builder writes only the ones `footerLines.ts` sets.
 */
export const FOOTER_MODE_TAGS = {
  /** A free model served the turn (guest mode, or a `:free` model). */
  free: { word: 'free', emoji: '🆓' },
  /**
   * Fresh: the reply did not use memories, the recent-days recap or history
   * from other channels. Nothing is deleted.
   */
  fresh: { word: 'fresh', emoji: '🌱' },
  /** Off the record: the reply ran with memory writing off, so the chat is not kept. */
  offRecord: { word: 'off-record', emoji: '🤫' },
  /**
   * Incognito: no memory used and nothing kept. Older replies carried this tag
   * for "not kept" alone; readers treat it as no-trace either way.
   */
  incognito: { word: 'incognito', emoji: '👻' },
  /** Stranger: a summoned, anonymous reply with no trace. */
  stranger: { word: 'stranger', emoji: '🫥' },
  /** The reply arrived after the turn had already timed out. */
  late: { word: 'late', emoji: '⏰' },
  /** Channel auto-response rather than a direct mention. */
  autoReply: { word: 'auto-reply', emoji: '📍' },
} as const;

/** One mode tag key, in render order. */
export type FooterModeTag = keyof typeof FOOTER_MODE_TAGS;

/** Mode tags in render order. */
export const FOOTER_MODE_TAG_ORDER: readonly FooterModeTag[] = [
  'free',
  'fresh',
  'offRecord',
  'incognito',
  'stranger',
  'late',
  'autoReply',
];

/**
 * Approved "mode ended" notice vocabulary (`-# <prefix><character> ended <t:UNIX:R>. <suffix>`).
 * Kept here so the strip pattern in `discord.ts` and the writer reuse one
 * source of truth, pairing each emoji/label prefix ONLY with its valid outcome
 * suffixes.
 */
export const FOOTER_MODE_ENDED_ENTRIES = {
  incognito: {
    prefix: `${FOOTER_MODE_TAGS.incognito.emoji} Incognito for `,
    suffixes: [
      'From this reply on, chats are remembered again.',
      "You're still off the record.",
      'Fresh mode is still on; chats are remembered again.',
    ],
  },
  offRecord: {
    prefix: `${FOOTER_MODE_TAGS.offRecord.emoji} Off the record with `,
    suffixes: ['From this reply on, chats are remembered again.'],
  },
  fresh: {
    prefix: `${FOOTER_MODE_TAGS.fresh.emoji} Fresh mode for `,
    suffixes: ['From this reply on, it uses what it remembers about you.'],
  },
} as const;

/** Label used for the character slot when an ended privacy mode targeted `all`. */
export const MODE_ENDED_ALL_CHARACTERS_LABEL = 'all characters';

/** Valid `(endedMode, remainingMode)` pairs for the five approved ended lines. */
export type ModeEndedTransition =
  | { readonly endedMode: 'incognito'; readonly remainingMode: 'normal' | 'offRecord' | 'fresh' }
  | { readonly endedMode: 'offRecord'; readonly remainingMode: 'normal' }
  | { readonly endedMode: 'fresh'; readonly remainingMode: 'normal' };

/** Input required to render one privacy-mode ended footer line. */
export type ModeEndedFooterNotice = ModeEndedTransition & {
  /** Character display name (ignored when `scope === 'all'`). */
  readonly characterName: string;
  /** Whether the ended session targeted a single character or `'all'`. */
  readonly scope: 'character' | 'all';
  /** ISO datetime when the timed mode ended (rendered as `<t:UNIX:R>`). */
  readonly endedAt: string;
};

/** Resolve the approved `{ prefix, suffix }` directly from {@link FOOTER_MODE_ENDED_ENTRIES}. */
export function resolveModeEndedTemplate(transition: ModeEndedTransition): {
  readonly prefix: string;
  readonly suffix: string;
} {
  if (transition.endedMode === 'incognito') {
    const entry = FOOTER_MODE_ENDED_ENTRIES.incognito;
    switch (transition.remainingMode) {
      case 'normal':
        return { prefix: entry.prefix, suffix: entry.suffixes[0] };
      case 'offRecord':
        return { prefix: entry.prefix, suffix: entry.suffixes[1] };
      case 'fresh':
        return { prefix: entry.prefix, suffix: entry.suffixes[2] };
    }
  }
  if (transition.endedMode === 'offRecord') {
    return {
      prefix: FOOTER_MODE_ENDED_ENTRIES.offRecord.prefix,
      suffix: FOOTER_MODE_ENDED_ENTRIES.offRecord.suffixes[0],
    };
  }
  return {
    prefix: FOOTER_MODE_ENDED_ENTRIES.fresh.prefix,
    suffix: FOOTER_MODE_ENDED_ENTRIES.fresh.suffixes[0],
  };
}

/** Kinds of one-time preset-change notice. */
export const PRESET_NOTICE_KINDS = ['updated', 'unshared'] as const;

/** One preset-change notice kind. */
export type PresetNoticeKind = (typeof PRESET_NOTICE_KINDS)[number];

/** One preset-change notice carried on a reply's metadata and footer input. */
export interface PresetNotice {
  presetName: string;
  changeKind: PresetNoticeKind;
}

/**
 * Approved one-time preset-change notice templates (`<prefix><name><suffix>`).
 * Single source of truth shared by the footer builder (`footerLines.ts`) and
 * the strip pattern (`discord.ts`).
 */
export const PRESET_NOTICE_TEMPLATES: Record<
  PresetNoticeKind,
  { readonly prefix: string; readonly suffix: string }
> = {
  updated: {
    prefix: 'Preset ',
    suffix: ' was updated — your replies now use the new settings.',
  },
  unshared: {
    prefix: 'Preset ',
    suffix: " is no longer shared; you'll keep using it.",
  },
} as const;

/** Most preset-change notice lines shown on a single reply. */
export const MAX_PRESET_NOTICES_PER_REPLY = 3;

/** Route tags — always words, in every style. */
export const FOOTER_ROUTE_TAGS = {
  /** The z.ai coding-plan route served the turn. */
  viaZai: 'via z.ai',
  /** `openrouter/free` picked the served model. */
  freeRouter: 'free router',
  /** `openrouter/auto` picked the served model. */
  autoRouter: 'auto router',
} as const;

const MODEL_REFUSED = 'model refused';

/**
 * Footer wording per announceable swap reason. `guest_mode` maps to `null`:
 * the substitution happens every guest turn and the `free` tag already says
 * it, so it renders no fallback line.
 */
export const FOOTER_FALLBACK_REASON: Record<QuotaFallbackCategoryValue, string | null> = {
  quota_exceeded: 'usage limit reached',
  rate_limit: 'rate limited',
  credit_exhaustion: 'out of credit',
  key_invalid: 'key rejected',
  model_not_found: 'model unavailable',
  server_error: 'provider error',
  routing_exhausted: 'provider error',
  timeout: 'timed out',
  network: 'network error',
  empty_response: 'empty reply',
  censored: MODEL_REFUSED,
  content_policy: MODEL_REFUSED,
  provider_content_refused: MODEL_REFUSED,
  guest_mode: null,
};

/**
 * Footer wording for failure categories outside the swap map (an
 * `ApiErrorCategory` that ends a turn without being retargetable). These
 * wordings were chosen in the implementation, not by the owner's reason map.
 */
export const FOOTER_FAILURE_ONLY_REASON = {
  authentication: 'key rejected',
  free_tier_quota: 'free limit reached',
  bad_request: 'request rejected',
  media_not_found: 'attachment unavailable',
  voice_not_found: 'voice unavailable',
  cloning_failed: 'voice clone failed',
  unknown: 'unknown error',
} as const;

/** Display names for LLM routes named in `Failed:` / `Fallback:` footer lines. */
export const FOOTER_ROUTE_NAMES = {
  /** Direct z.ai coding-plan route. */
  [AIProvider.ZaiCoding]: 'z.ai',
  /** OpenRouter route. */
  [AIProvider.OpenRouter]: 'OpenRouter',
} as const;

/** Word for a denied piggyback model, as in `Fallback: z-ai/glm-5.3-flash unavailable`. */
export const FOOTER_UNAVAILABLE = 'unavailable';

/** Prefix naming the z.ai route when a swap left it (`Fallback: z.ai rate limited`). */
export const FOOTER_ZAI_ROUTE_PREFIX = `${FOOTER_ROUTE_NAMES[AIProvider.ZaiCoding]} `;

/** Suffix on a failure where two models on the same route failed (`Failed: rate limited, both models`). */
export const FOOTER_BOTH_MODELS_SUFFIX = ', both models';

/**
 * Suffix on a failure where a second attempt was recorded without enough route
 * or category detail to name each route's own reason (missing category on
 * differing routes, or a missing/unknown route), and kept in the strip pattern
 * for historical lines (`Failed: provider error, both routes`).
 */
export const FOOTER_BOTH_ROUTES_SUFFIX = ', both routes';

/** Joiners shared by `footerLines.ts` and `BOT_FOOTER_PATTERNS.FAILED` so the two cannot drift. */
export const FOOTER_FAILED_JOINERS = {
  /** Between a route name and that route's own reason (`z.ai rate limited`). */
  reason: ' ',
  /** Between a shared reason and two route names (`rate limited on z.ai and OpenRouter`). */
  on: ' on ',
  /** Between two route names sharing one reason (`z.ai and OpenRouter`). */
  and: ' and ',
  /** Between two route-specific failure clauses (`z.ai rate limited, OpenRouter out of credit`). */
  comma: ', ',
} as const;

/** Colon-terminated line labels (`<Label>: …`). */
export const FOOTER_LABELS = {
  mode: 'Mode',
  fallback: 'Fallback',
  failed: 'Failed',
  voice: 'Voice',
} as const;

/**
 * Space-separated transcription attribution prefix (`-# via [<provider>](<url>)`),
 * distinct from the colon-terminated labels in {@link FOOTER_LABELS}.
 */
export const FOOTER_TRANSCRIPT_PREFIX = 'via';

/**
 * URL origins emitted by `buildModelInfoUrl` in `ai.ts`. Scopes the bare-link
 * arm of `BOT_FOOTER_PATTERNS.MODEL` so character-authored subtext links to
 * unrelated hosts are not stripped; pinned by `discord.test.ts`.
 */
export const FOOTER_MODEL_URL_ORIGINS = ['https://openrouter.ai/', 'https://docs.z.ai/'] as const;

/** Every distinct reason phrase the footer can render, longest first (regex alternation order). */
export function footerReasonPhrases(): string[] {
  const phrases = new Set<string>();
  for (const value of Object.values(FOOTER_FALLBACK_REASON)) {
    if (value !== null) {
      phrases.add(value);
    }
  }
  for (const value of Object.values(FOOTER_FAILURE_ONLY_REASON)) {
    phrases.add(value);
  }
  return [...phrases].sort((a, b) => b.length - a.length);
}

/** Escape a literal for use inside a RegExp source. */
export function escapeFooterRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
