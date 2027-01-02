/**
 * Message → Character Lookup
 *
 * Shared resolution for message context-menu actions ("Chime In", "Edit
 * Character", and "Reroll"). Resolves the character slug and incognito state
 * for a clicked assistant Discord message from `conversation_history` via the
 * gateway lookup route. For legacy rows that predate
 * `messageMetadata.incognito`, infers incognito in order: rendered no-trace
 * mode footer present → incognito; live long-term memory exists for the
 * triggering user message → not incognito; otherwise → incognito (fails toward
 * privacy).
 *
 * When the stored history row has been removed by the retention sweep and
 * `fallbackContext` is supplied (with `allowFallback` not disabled), falls back
 * to the shared bot-character display-name parser and strict personality loader,
 * inferring incognito from the rendered footer (scanning forward through
 * multi-part continuation chunks when needed). Swept-row lookup resolves by
 * display name/alias via `loadPersonalityStrict` (matching
 * `ReplyResolutionService` tier 3), so a renamed character or colliding display
 * name/alias can resolve to a different character visible to the caller (Edit
 * Character remains gated by `canEdit`).
 */

import {
  ChannelType,
  type ChatInputCommandInteraction,
  type MessageContextMenuCommandInteraction,
} from 'discord.js';
import { BOT_FOOTER_PATTERNS } from '@tzurot/common-types/constants/discord';
import { footerHasModeTag } from '@tzurot/common-types/constants/footerLines';
import { type FooterModeTag } from '@tzurot/common-types/constants/footerVocabulary';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getPersonalityLoader } from '../services/serviceRegistry.js';
import { CATALOG } from '../ux/catalog/catalog.js';
import { classifyGatewayFailure } from '../ux/catalog/classify.js';
import { renderSpec } from '../ux/render/render.js';
import { identifyBotCharacterMessage } from './botCharacterMessage.js';
import { createDeferredContext, type DeferredCommandContext } from './commandContext/index.js';
import { lookupPersonalityFromMessage } from './gatewayServiceCalls.js';
import {
  isOlderThanHistoryRetention,
  resolveSweptReplyIncognito,
  type TimestampedCharacterMessage,
} from './sweptReplyIncognito.js';

const logger = createLogger('messageCharacterLookup');

/** Error detail rendered when a clicked message does not resolve to a character turn. */
export const NOT_A_CHARACTER_MESSAGE = "That message isn't from a character.";

/** Error detail rendered when a swept reply's character cannot be loaded for the caller. */
export const CHARACTER_UNAVAILABLE_MESSAGE =
  "I couldn't find a character you can use matching this reply (it may have been renamed, deleted, or made private).";

/** Error detail rendered when a history-requiring action targets a swept (>retention) reply. */
export const TOO_OLD_MESSAGE = `This reply is older than ${CLEANUP_DEFAULTS.DAYS_TO_KEEP_HISTORY} days and requires its stored history.`;

/** Error detail rendered when a history-requiring action targets a reply whose row is absent before the retention cutoff. */
export const HISTORY_UNAVAILABLE_MESSAGE = "This reply's history is no longer available.";

export interface ResolvedMessageCharacter {
  personalityId: string;
  personalityName?: string;
  personalitySlug: string;
  incognito: boolean;
}

export interface ResolveMessageCharacterFallbackContext {
  userId: string;
  isDM: boolean;
  clientUserId: string;
  botTag: string | null;
  channel?: unknown;
}

export interface ResolveMessageCharacterOptions {
  needIncognito?: boolean;
  allowFallback?: boolean;
  fallbackContext?: ResolveMessageCharacterFallbackContext;
}

export type ResolveMessageCharacterOutcome =
  | { ok: true; character: ResolvedMessageCharacter }
  | {
      ok: false;
      reason: 'not-character' | 'character-unavailable' | 'too-old' | 'history-unavailable';
    };

/** Modes under which a reply left no trace (`footerReaders.test.ts` pins the set). */
const NO_TRACE_MODE_TAGS: readonly FooterModeTag[] = ['incognito', 'stranger', 'offRecord'];

/**
 * Check whether a Discord message's rendered content says the reply left no
 * trace: the `incognito` / 👻, `stranger` / 🫥 or `off-record` / 🤫 tag on the
 * model or mode line, or the legacy standalone incognito line older replies
 * carry. The legacy check uses a fresh non-global `RegExp` built from
 * `BOT_FOOTER_PATTERNS.INCOGNITO_MODE.source` so the shared `/g` regex's
 * `lastIndex` state is neither read nor mutated.
 */
export function footerIsIncognito(content: string): boolean {
  return (
    NO_TRACE_MODE_TAGS.some(tag => footerHasModeTag(content, tag)) ||
    new RegExp(BOT_FOOTER_PATTERNS.INCOGNITO_MODE.source).test(content)
  );
}

const NOT_CHARACTER_REASON = 'not-character' as const;
const NOT_CHARACTER_OUTCOME: ResolveMessageCharacterOutcome = {
  ok: false,
  reason: NOT_CHARACTER_REASON,
};

async function resolveSweptFallbackOutcome(
  targetMessage: TimestampedCharacterMessage,
  ctx: ResolveMessageCharacterFallbackContext,
  opts: ResolveMessageCharacterOptions
): Promise<ResolveMessageCharacterOutcome> {
  const identity = identifyBotCharacterMessage(
    targetMessage,
    ctx.clientUserId,
    ctx.isDM,
    ctx.botTag
  );
  if (identity.kind === NOT_CHARACTER_REASON) {
    return NOT_CHARACTER_OUTCOME;
  }

  if (opts.allowFallback === false) {
    return {
      ok: false,
      reason: isOlderThanHistoryRetention(targetMessage) ? 'too-old' : 'history-unavailable',
    };
  }

  if (identity.displayName === null) {
    return { ok: false, reason: 'character-unavailable' };
  }

  const personality = await getPersonalityLoader().loadPersonalityStrict(
    identity.displayName,
    ctx.userId
  );
  if (personality === null || personality.slug.length === 0) {
    return { ok: false, reason: 'character-unavailable' };
  }

  const incognito =
    opts.needIncognito === true
      ? await resolveSweptReplyIncognito(targetMessage, ctx.channel, ctx.isDM, footerIsIncognito)
      : false;

  return {
    ok: true,
    character: {
      personalityId: personality.id,
      personalityName: personality.displayName,
      personalitySlug: personality.slug,
      incognito,
    },
  };
}

/**
 * Resolve the character and incognito state for a right-clicked Discord
 * message, returning a structured outcome that distinguishes non-character
 * messages, unavailable swept characters, and missing history rows for
 * history-requiring actions (`allowFallback: false`).
 *
 * Incognito precedence for stored rows:
 * 1. The DB row's `messageMetadata.incognito` (true/false) wins when present.
 * 2. When `null`/`undefined` (rows predating the field): if the message's
 *    rendered content carries a no-trace mode footer → `true`; else if a live
 *    long-term memory exists for the triggering user message
 *    (`triggerMemoryExists === true`) → `false`; else → `true` (fails toward
 *    privacy).
 *
 * Incognito precedence for swept rows (DB lookup returned `null`, fallback
 * allowed): delegates to `resolveSweptReplyIncognito` when `needIncognito` is
 * requested.
 */
export async function resolveMessageCharacterOutcome(
  targetMessage: TimestampedCharacterMessage,
  opts?: ResolveMessageCharacterOptions
): Promise<ResolveMessageCharacterOutcome> {
  const row =
    opts?.needIncognito === true
      ? await lookupPersonalityFromMessage(targetMessage.id, {
          includeIncognitoEvidence: true,
        })
      : await lookupPersonalityFromMessage(targetMessage.id);

  if (row === null) {
    if (opts?.fallbackContext === undefined) {
      return NOT_CHARACTER_OUTCOME;
    }
    return resolveSweptFallbackOutcome(targetMessage, opts.fallbackContext, opts);
  }

  if (row.role !== MessageRole.Assistant) {
    return NOT_CHARACTER_OUTCOME;
  }
  const slug = row.personalitySlug;
  if (slug === undefined || slug.length === 0) {
    return NOT_CHARACTER_OUTCOME;
  }

  // The stored flag reflects the original turn's incognito state, which
  // includes the original requester's `/memory incognito` session
  // (`ConversationalRAGService.ts` `incognitoModeActive`), so a Chime In on
  // such a reply runs incognito for the clicker too — intended (sticky, fails
  // toward privacy); and a clicker's own `/memory incognito` still forces
  // incognito in ai-worker, so privacy only widens.
  // Semantically the legacy fallback order is footer first, then memory; in
  // execution the gateway's triggerMemoryExists query runs first on every
  // legacy lookup that sends `includeIncognitoEvidence` (before bot-client
  // sees the footer). That is by design — do not make the gateway skip it, or
  // the memory fallback is lost when no footer is present.
  const incognito =
    row.incognito ??
    (footerIsIncognito(targetMessage.content) ? true : row.triggerMemoryExists !== true);

  return {
    ok: true,
    character: {
      personalityId: row.personalityId,
      personalityName: row.personalityName,
      personalitySlug: slug,
      incognito,
    },
  };
}

/**
 * Resolve the character and incognito state for a right-clicked Discord
 * message. Returns `null` when resolution fails for any reason.
 */
export async function resolveMessageCharacter(
  targetMessage: TimestampedCharacterMessage,
  opts?: ResolveMessageCharacterOptions
): Promise<ResolvedMessageCharacter | null> {
  const outcome = await resolveMessageCharacterOutcome(targetMessage, opts);
  return outcome.ok ? outcome.character : null;
}

const FAILURE_REASON_MESSAGES: Record<
  Extract<ResolveMessageCharacterOutcome, { ok: false }>['reason'],
  string
> = {
  [NOT_CHARACTER_REASON]: NOT_A_CHARACTER_MESSAGE,
  'character-unavailable': CHARACTER_UNAVAILABLE_MESSAGE,
  'too-old': TOO_OLD_MESSAGE,
  'history-unavailable': HISTORY_UNAVAILABLE_MESSAGE,
};

function buildFallbackContext(
  interaction: MessageContextMenuCommandInteraction
): ResolveMessageCharacterFallbackContext | null {
  const userId = interaction.user?.id ?? '';
  const clientUser = interaction.client?.user ?? interaction.targetMessage.client?.user;
  const clientUserId = clientUser?.id ?? '';
  if (userId.length === 0 || clientUserId.length === 0) {
    return null;
  }
  return {
    userId,
    isDM: interaction.channel?.type === ChannelType.DM || interaction.guildId === null,
    clientUserId,
    botTag: clientUser?.tag ?? null,
    channel: interaction.channel,
  };
}

/**
 * Resolve the character for a message context-menu interaction, or edit the
 * deferred ephemeral reply with the validation or classified gateway error and
 * return `null`.
 */
export async function resolveMessageCharacterOrReply(
  interaction: MessageContextMenuCommandInteraction,
  opts?: {
    needIncognito?: boolean;
    allowFallback?: boolean;
    refusalMessages?: Partial<Record<'too-old' | 'history-unavailable', string>>;
  }
): Promise<ResolvedMessageCharacter | null> {
  const fallbackContext = buildFallbackContext(interaction);

  let outcome: ResolveMessageCharacterOutcome;
  try {
    outcome = await resolveMessageCharacterOutcome(interaction.targetMessage, {
      needIncognito: opts?.needIncognito,
      allowFallback: opts?.allowFallback,
      ...(fallbackContext !== null ? { fallbackContext } : {}),
    });
  } catch (error) {
    logger.warn(
      { err: error, targetId: interaction.targetMessage.id },
      'Failed to resolve character for message action'
    );
    await interaction.editReply({
      content: renderSpec(classifyGatewayFailure(error, 'character', { operation: 'read' })),
    });
    return null;
  }

  if (outcome.ok) {
    return outcome.character;
  }

  const reasonMessage =
    outcome.reason === 'too-old' || outcome.reason === 'history-unavailable'
      ? (opts?.refusalMessages?.[outcome.reason] ?? FAILURE_REASON_MESSAGES[outcome.reason])
      : FAILURE_REASON_MESSAGES[outcome.reason];

  await interaction.editReply({
    content: renderSpec(CATALOG.error.validation(reasonMessage)),
  });
  return null;
}

/**
 * Build a `DeferredCommandContext` from a message context-menu interaction.
 * `CommandHandler.handleContextMenuCommand` has already deferred the
 * interaction ephemerally before invoking `execute`, and neither
 * `runCharacterTurn` (with an explicit `characterArg`) nor
 * `openCharacterEditDashboard` reads slash command options.
 */
export function createContextMenuDeferredContext(
  interaction: MessageContextMenuCommandInteraction
): DeferredCommandContext {
  return createDeferredContext(interaction as unknown as ChatInputCommandInteraction, true);
}
