/**
 * Character Turn Engine
 *
 * The shared core behind the three character-turn commands (`/chat`,
 * `/random`, `/chime-in`).
 * Push-based delivery: submits the job, registers a slash-context with
 * JobTracker, and returns. MessageHandler.handleSlashJobResult delivers
 * the response when the ResultsListener stream emits the result. This
 * matches the @mention path's delivery model and removes the 2-min
 * polling cap that was orphaning long-running free-model jobs.
 *
 * Supports two modes:
 * 1. **Chat mode** (message provided):
 *    - Bot sends user's message as visible channel message: **Username:** message
 *    - Character responds to that message
 *
 * 2. **Weigh-in mode** (no message):
 *    - No user message is sent to the channel
 *    - Character is "summoned" to contribute to the ongoing conversation
 *    - Uses conversation history to generate a contextual response
 *
 * DMs are supported: a `/chat` invocation in a DM is delivered via
 * DMChannel.send (the same surface @mention chat in DMs uses).
 */

import { Collection, escapeMarkdown, type Message } from 'discord.js';
import {
  chatOptions,
  randomOptions,
  chimeInOptions,
} from '@tzurot/common-types/generated/commandOptions';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { isTypingChannel, type TypingChannel } from '@tzurot/common-types/types/discord-types';
import { splitMessage } from '@tzurot/common-types/utils/discord';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import {
  getPersonalityLoader,
  getMessageContextBuilder,
  getConversationPersistence,
  getJobTracker,
} from '../serviceRegistry.js';
import { resolveUserContext } from '../contextBuilder/UserContextResolver.js';
import { clientsForUser, getServiceClient } from '../../utils/gatewayClients.js';
import {
  resolveChatLlmConfig,
  buildExtendedContextSettings,
  type ExtendedContextSettings,
} from './chatConfigResolution.js';
import { runSlashChatGates } from './slashChatGates.js';
import { generate } from '../../utils/gatewayServiceCalls.js';
import type { MessageContext } from '../../types.js';
import { resolveCharacterSlug, finalizeDeferredReply } from './randomPick.js';
import { CATALOG } from '../../ux/catalog/catalog.js';
import { renderSpec } from '../../ux/render/render.js';

const logger = createLogger('character-turn');

/**
 * Validate that the channel supports the push-delivery surface
 * (TypingChannel covers GuildText, DM, NewsChannel, PublicThread,
 * PrivateThread). Returns the narrowed channel or null.
 */
function validateChannel(context: DeferredCommandContext): TypingChannel | null {
  const channel = context.channel;
  if (!channel || !isTypingChannel(channel)) {
    return null;
  }
  return channel;
}

/**
 * Weigh-in mode indicator message
 * Minimal prompt that tells the AI to respond to conversation context
 * without meta-awareness of being explicitly invoked.
 *
 * Exported so the synthetic-anchor test can assert against it rather than a
 * fragile string literal (a wording change then surfaces at the import, not as
 * a confusing value mismatch).
 */
export const WEIGH_IN_MESSAGE = '[Reply naturally to the context above]';

/**
 * Result of getting the anchor message for context building
 */
interface AnchorMessageResult {
  success: true;
  message: Message;
}

interface AnchorMessageError {
  success: false;
  error: string;
}

type GetAnchorMessageResult = AnchorMessageResult | AnchorMessageError;

/**
 * Get an anchor message for context building.
 * Chat mode: send user message and return it.
 * Weigh-in mode: a synthetic anchor carrying WEIGH_IN_MESSAGE (see below).
 */
async function getAnchorMessage(
  channel: TypingChannel,
  isWeighInMode: boolean,
  sendUserMessageParams: SendUserMessageParams | null
): Promise<GetAnchorMessageResult> {
  if (!isWeighInMode && sendUserMessageParams !== null) {
    const message = await sendAndPersistUserMessage(sendUserMessageParams);
    return { success: true, message };
  }

  // Weigh-in mode: the current turn carries NO real user message — the
  // personality is asked to read the room and respond. Anchor on a synthetic,
  // content-less message carrying only WEIGH_IN_MESSAGE.
  //
  // We must NOT anchor on the real latest channel message: the thin-envelope
  // assembler re-derives the current turn from anchor.content + the anchor's
  // voice transcript (RawEnvelopeBuilder's rawMessageContent / rawRoutingTranscript),
  // so a real anchor leaks the latest message's text AND transcribes its voice
  // attachment into the current turn — even when that message is from a
  // different character. The latest message still reaches the prompt as
  // HISTORY: the extended-context fetch omits `before` in weigh-in
  // (MessageContextBuilder), so it includes the most recent N messages (the
  // anchor's id is unused) where voice transcripts get the proper
  // <voice_transcripts> wrapper.
  return { success: true, message: createSyntheticWeighInAnchor(channel) };
}

/**
 * Build a field-only synthetic `Message` — the anchor for EVERY weigh-in turn,
 * not just empty channels.
 *
 * The anchor's `content` is WEIGH_IN_MESSAGE: the thin-envelope assembler
 * re-derives the current turn from anchor.content, so this is what becomes the
 * "read the room" user turn. We deliberately do NOT anchor on the real latest
 * channel message — that would leak its text + voice transcript into the current
 * turn (see getAnchorMessage). The real recent messages arrive as HISTORY via
 * the extended-context fetch instead.
 *
 * buildContext only READS from the anchor — it never mutates it or calls Discord
 * API methods (no `.fetch`/`.reply`/`.react`). It DOES call Collection accessors
 * (`.some`/`.size`/`.values`) on the field VALUES (`attachments`, `mentions.users`),
 * so those carry real `Collection`s, not bare objects. For weigh-in the author/
 * member are overridden and the id is unused, so nothing real beyond the channel
 * handle is needed. MessageContextBuilder's field-only-anchor test runs
 * buildContext through this exact shape — if a field this synthetic omits starts
 * being read (as `mentions` once was), that test fails loudly rather than
 * crashing at runtime.
 */
export function createSyntheticWeighInAnchor(channel: TypingChannel): Message {
  return {
    // Never sent to Discord (a weigh-in sends either no `before` or a reroll's
    // `liveFetchBefore`, never this id); a
    // readable placeholder keeps any incidental debug log clear rather than ''.
    id: 'synthetic-weigh-in-anchor',
    channel,
    client: channel.client,
    guild: 'guild' in channel ? channel.guild : null,
    // guildId/channelId are Discord.js prototype getters — absent on this plain
    // object — but buildBlockDeniedChecker (via MessageContextBuilder) reads them
    // to scope denylist lookups. Without them, guild- and channel-scoped blocks
    // would silently no-op on every weigh-in; populate them from the channel.
    guildId: 'guild' in channel ? channel.guild.id : null,
    channelId: channel.id,
    // May be null pre-login, but that's safe: the weigh-in call passes
    // `overrideUser`, so MessageContextBuilder resolves the user identity from
    // that — never from this anchor's `author`.
    author: channel.client?.user ?? null,
    member: null,
    // The read-the-room instruction IS the weigh-in current turn — the worker
    // builds the turn from anchor.content. No real channel message is used.
    content: WEIGH_IN_MESSAGE,
    attachments: new Collection(),
    embeds: [],
    messageSnapshots: new Collection(),
    reference: null,
    // RawEnvelopeBuilder reads `mentions.users` (.size / .values()); the
    // synthetic anchor has no mentions, but the field must exist or the read throws.
    mentions: { users: new Collection() },
  } as unknown as Message;
}

/**
 * Apply the two orthogonal summon concerns to the built context:
 * - **Framing** (`isWeighInMode`): the prompt is a read-the-room system
 *   instruction, not a user message. A weigh-in is NOT gated on having prior
 *   conversation — it just generates (an empty/quiet room is a valid thing to
 *   read); the only structural precondition is an anchor message to build from
 *   (see getAnchorMessage).
 * - **Anonymity** (`incognito`): drop the persona attribution (no `<from>` tag)
 *   so ai-worker skips persona + LTM read/write + epoch. A personal summon
 *   (`incognito=false`) keeps its persona while still using weigh-in framing.
 */
export function adjustContextForWeighInMode(
  context: MessageContext,
  isWeighInMode: boolean,
  incognito: boolean
): void {
  if (isWeighInMode) {
    context.isWeighIn = true;
  }
  if (incognito) {
    context.activePersonaId = undefined;
    context.activePersonaName = undefined;
  }
  context.incognito = incognito;
}

/**
 * Parameters for sending user message to Discord
 */
interface SendUserMessageParams {
  channel: TypingChannel;
  displayName: string;
  message: string;
  personality: LoadedPersonality;
  personaId: string;
  guildId: string | null;
  /** True for an anonymous summon carrying a message (`/random message:... incognito:true`). */
  incognito?: boolean;
}

/**
 * Send the user's message to Discord as the channel echo and save it to
 * conversation history.
 *
 * The `message` slash option accepts up to CHAT_MESSAGE_INPUT_MAX_LENGTH, which is
 * more than one Discord message can carry, so the echo is split into
 * MESSAGE_LENGTH-budgeted chunks (the display prefix counts against that budget)
 * and EACH chunk becomes both its own Discord message and its own conversation
 * row. The LAST chunk is returned as the turn's anchor: the worker re-derives the
 * current turn from the anchor's own content, so the earlier chunks reach the
 * prompt as ordinary history rows instead of needing a wire-level change.
 *
 * Returns the anchor Message for context building and trigger tracking.
 */
async function sendAndPersistUserMessage(params: SendUserMessageParams): Promise<Message> {
  const { channel, displayName, message, personality, personaId, guildId, incognito } = params;

  const prefix = `**${displayName}:** `;
  // decorateForcedSplits off: content wider than the budget is cut either way, but the
  // default decorations — a '...' marker on a force-split token, re-closing/re-opening
  // ``` fences around a cut inside a code block — would be stored in the history row and
  // re-sent to the model as if the user had typed them. Off, the splitter adds no
  // synthetic character at all (it still re-flows whitespace at a boundary, which is its
  // own behavior and not decoration). That holds for the display side too: the text is
  // the user's own, and an unmarked cut is the honest rendering.
  const chunks = splitMessage(message, DISCORD_LIMITS.MESSAGE_LENGTH - prefix.length, {
    decorateForcedSplits: false,
  });
  if (chunks.length === 0) {
    throw new Error('splitMessage returned no chunks for a non-empty message');
  }

  // Send every chunk before persisting any of them, so a mid-send throw reaches
  // runCharacterTurn's catch with nothing half-written to the DB. That is the DB half
  // of the story only: the chunks already sent stay POSTED in the channel, orphaned
  // without history rows, while the turn itself aborts and no reply is generated. The
  // accepted trade-off is which side may be inconsistent — visible-but-unrecorded
  // beats a partially-recorded turn the model would then read as complete. Pinned by
  // 'aborts the turn without persisting anything when a later chunk fails to send'.
  const echoes: Message[] = [];
  for (const chunk of chunks) {
    echoes.push(await channel.send(prefix + chunk));
  }

  // Persist each row at ITS OWN echo's Discord createdAt so a stored row's timestamp equals
  // its snowflake time. The caller anchors the assistant row to the last echo's createdAt +
  // 1ms, so the pair stays ordered (user < assistant) AND consistent with the real Discord
  // timeline — a pre-send timestamp would land the pair ahead of the echo's snowflake and let
  // the extended-context merge (which sees the echo at its real snowflake time) invert them.
  // The stored content is UNPREFIXED: the `**Name:**` prefix is a channel-display affordance,
  // not part of what the user said.
  const persist = async (echo: Message, content: string): Promise<void> => {
    try {
      await getConversationPersistence().saveUserMessageFromFields({
        channelId: channel.id,
        guildId,
        discordMessageId: echo.id,
        personality,
        personaId,
        messageContent: content,
        timestamp: echo.createdAt,
        ...(incognito === true && { incognito: true, incognitoKind: 'summon' as const }),
      });
    } catch (err) {
      logger.warn({ err, messageId: echo.id }, 'Failed to save user message');
    }
  };

  // Single chunk — fire-and-forget: a trade-off between responsiveness and guaranteed
  // persistence (on a DB failure the Discord message still posts but misses history).
  // This matches the @mention pattern and prioritizes UX over perfect data consistency.
  //
  // Multiple chunks — awaited: only the LAST chunk rides along as the anchor, so the
  // earlier ones reach the turn solely through the stored history, and a fire-and-forget
  // write could still be in flight when the job reads it. A failed write is still only
  // warned about (the catch above), never thrown — the same trade-off, different timing.
  if (echoes.length === 1) {
    void persist(echoes[0], chunks[0]);
  } else {
    await Promise.all(echoes.map((echo, index) => persist(echo, chunks[index])));
  }

  return echoes[echoes.length - 1];
}

/** Parameters for building chat context */
interface BuildChatContextParams {
  anchorMessage: Message;
  personality: LoadedPersonality;
  messageContent: string;
  extendedContextSettings: ExtendedContextSettings;
  commandContext: DeferredCommandContext;
  isWeighInMode: boolean;
  /** Anonymity flag: skip persona + memory + epoch (the read-the-room framing
   *  stays under isWeighInMode). Defaults are resolved by the caller. */
  incognito: boolean;
}

/**
 * Build context for chat command with proper user identity override.
 */
async function buildChatContext(
  params: BuildChatContextParams
): Promise<{ context: MessageContext; personaId: string }> {
  const {
    anchorMessage,
    personality,
    messageContent,
    extendedContextSettings,
    commandContext,
    isWeighInMode,
    incognito,
  } = params;

  const contextBuilder = getMessageContextBuilder();
  const buildResult = await contextBuilder.buildContext(
    anchorMessage,
    personality,
    messageContent,
    {
      extendedContext: extendedContextSettings,
      botUserId: anchorMessage.client.user?.id,
      overrideUser: commandContext.user,
      overrideMember: commandContext.member ?? null, // null for DMs
      isWeighInMode,
      incognito,
    }
  );

  // Adjust context: weigh-in framing under isWeighInMode; anonymity (persona
  // clear + incognito flag) under incognito. A weigh-in is no longer gated on
  // non-empty history — it just generates.
  adjustContextForWeighInMode(buildResult.context, isWeighInMode, incognito);

  // Set trigger message ID for diagnostic tracking (chat mode only)
  if (!isWeighInMode) {
    buildResult.context.triggerMessageId = anchorMessage.id;
  }

  // `personaId` is intentionally kept even when `incognito` cleared
  // `context.activePersonaId`: `conversation_history.persona_id` is non-null
  // and owns edit/reroll/reasoning access control plus account export/erasure.
  // Cross-channel isolation is enforced at read time via `messageMetadata.incognito`
  // / `incognitoKind` in `ConversationHistoryService.getCrossChannelHistory`.
  return { context: buildResult.context, personaId: buildResult.personaId };
}

/**
 * Submit the job and register a slash-context with JobTracker. The result
 * arrives asynchronously via `MessageHandler.handleSlashJobResult` —
 * this function returns as soon as the job is in flight.
 */
interface SubmitJobParams {
  channel: TypingChannel;
  personality: LoadedPersonality;
  context: MessageContext;
  characterSlug: string;
  isWeighInMode: boolean;
  personaId: string;
  guildId: string | null;
  clientId: string | undefined;
  userMessageTime: Date;
  userId: string;
}

async function submitAndTrackJob(params: SubmitJobParams): Promise<void> {
  const {
    channel,
    personality,
    context,
    characterSlug,
    isWeighInMode,
    personaId,
    guildId,
    clientId,
    userMessageTime,
    userId,
  } = params;

  const { jobId, requestId } = await generate(personality, context);
  logger.info({ jobId, requestId, characterSlug, isWeighInMode }, 'Slash job submitted');

  getJobTracker().trackJob(jobId, {
    kind: 'slash',
    channel,
    guildId,
    clientId,
    userMessageTime,
    personality,
    personaId,
    characterSlug,
    isWeighInMode,
    userId,
  });
}

/** The random-pick pool filters, as `resolveCharacterSlug` consumes them. */
export interface RandomPickFilters {
  excludePrivate: boolean;
  onlyMine: boolean;
  /** Discovery-tag filter, or null when the user gave no `tag`. */
  tag?: string | null;
}

/**
 * Read the random-pick filter flags out of the typed slash options.
 *
 * Extracted from `handleChat` so the two `?? false` defaults don't push the
 * caller over the cyclomatic-complexity cap; the per-flag default expansion
 * lives here where it's the function's only concern. Each filter is
 * independent — see `ResolveCharacterSlugOptions` for the AND-composition.
 */
function readRandomPickFilters(options: ReturnType<typeof randomOptions>): RandomPickFilters {
  return {
    excludePrivate: options['exclude-private']() ?? false,
    onlyMine: options['only-mine']() ?? false,
    tag: options.tag(),
  };
}

/**
 * Shared core for the three character-turn commands (`/chat`, `/random`,
 * `/chime-in`). They differ only in how they resolve their inputs:
 *
 * - **`/chat`**: a named character + a required message → chat mode.
 * - **`/random`**: `characterArg=null` forces a random pick; with a
 *   message it's a chat, with no message it's a weigh-in ("read the room").
 * - **`/chime-in`**: a named character + no message → weigh-in mode
 *   (anonymous, no persona, no LTM, no STM-reset epoch).
 *
 * Weigh-in is derived purely from `message` being absent/empty, so all three
 * funnel through the same delivery path. Uses MessageContextBuilder for parity
 * with @mentions (context epoch, guild member info, user timezone).
 */
/**
 * Gate the turn (denylist + NSFW), then resolve the persona and config-cascade
 * prerequisites a chat turn needs. Returns `null` when a gate blocked the turn
 * (a reply has already been sent) so the caller can bail. Extracted from
 * {@link runCharacterTurn} to keep that handler within the line budget.
 */
async function resolveTurnPrereqs(
  context: DeferredCommandContext,
  personality: LoadedPersonality,
  channel: TypingChannel,
  discordDisplayName: string
): Promise<{
  userContext: Awaited<ReturnType<typeof resolveUserContext>>;
  displayName: string;
  extendedContextSettings: ExtendedContextSettings;
} | null> {
  // Gate parity with the message pipeline (PersonalityChatManager.runGates),
  // which the slash path used to skip. A blocked turn has already replied.
  const { userClient } = clientsForUser(context.user);
  if (await runSlashChatGates(context, personality, channel, userClient)) {
    return null;
  }

  // Resolve persona (id + display name) via routing-context — bot-client never
  // touches Prisma; the gateway runs provisioning + the persona cascade.
  const userContext = await resolveUserContext(context.user, personality, discordDisplayName, {
    serviceClient: getServiceClient(),
  });

  // Resolve the config cascade (user/channel overrides) and derive the
  // extended-context settings — the same resolution the message pipeline runs,
  // so /character chat honours overrides instead of silently using defaults.
  const resolvedConfig = await resolveChatLlmConfig(userClient, personality, channel.id);

  return {
    userContext,
    displayName: userContext.personaName ?? discordDisplayName,
    extendedContextSettings: buildExtendedContextSettings(resolvedConfig),
  };
}

/**
 * Run ONE character turn end to end.
 *
 * Exported for the tag fan-out (`chimeInTag.ts`), which runs several of these
 * against a SINGLE interaction. Such a caller passes a context whose
 * `editReply`/`deleteReply` have been redirected (see `sharedReplyContext`)
 * so a per-character failure can't overwrite or delete the fan-out notice that
 * already occupies the deferred reply.
 */
export async function runCharacterTurn(
  context: DeferredCommandContext,
  params: {
    /** Provided character slug, or null to force a random pick. */
    characterArg: string | null;
    /** User message, or null/empty for weigh-in mode. */
    message: string | null;
    /** Random-pick filters — only meaningful when characterArg is null. */
    filters: RandomPickFilters;
    /**
     * The `incognito` option from chime-in/random (null when unset). null →
     * default to weigh-in mode (no-message summons are anonymous, with-message
     * are personal); explicit true/false overrides. Absent for /chat.
     */
    incognitoOption?: boolean | null;
  }
): Promise<void> {
  const { characterArg, message, filters, incognitoOption } = params;
  const userId = context.user.id;
  const isWeighInMode = message === null || message.trim().length === 0;
  // Anonymity flag (separate from the read-the-room framing). Defaults to
  // isWeighInMode so existing behavior is preserved; the option overrides it.
  const incognito = incognitoOption ?? isWeighInMode;
  const discordDisplayName = context.member?.displayName ?? context.user.displayName;

  // Resolve the character slug (either provided or a random pick).
  const resolved = await resolveCharacterSlug(characterArg, context, filters);
  if (resolved.kind === 'error') {
    await context.editReply({ content: resolved.message });
    return;
  }
  const characterSlug = resolved.slug;
  const isRandomPick = resolved.randomPick;

  logger.info(
    { characterSlug, userId, messageLength: message?.length ?? 0, isWeighInMode, isRandomPick },
    'Processing chat request'
  );

  try {
    // 1. Load and validate personality. STRICT: a gateway failure throws (caught
    // below → "try again"); `null` means the character genuinely doesn't exist /
    // isn't accessible. A transient failure must not surface as a false "not found".
    const personality = await getPersonalityLoader().loadPersonalityStrict(characterSlug, userId);
    if (!personality) {
      await context.editReply({
        content: renderSpec(
          CATALOG.error.notFound('Character', { name: escapeMarkdown(characterSlug) })
        ),
      });
      return;
    }

    // 2. Validate channel supports push delivery (covers Guild text/threads + DMs)
    const channel = validateChannel(context);
    if (!channel) {
      await context.editReply({
        content:
          'This channel type is not supported. Try a text channel, thread, DM, or announcement channel.',
      });
      return;
    }

    // 3-5. Gate the turn (denylist + NSFW), then resolve the persona + config
    //      cascade prerequisites. A blocked turn has already replied — bail.
    const prereqs = await resolveTurnPrereqs(context, personality, channel, discordDisplayName);
    if (prereqs === null) {
      return;
    }
    const { userContext, displayName, extendedContextSettings } = prereqs;

    // 5. Replace the deferred "thinking..." indicator before sending messages.
    await finalizeDeferredReply(context, personality, isRandomPick);

    // 6. Get a Discord Message object to use for context building with extended context.
    //    For a non-weigh-in turn this posts the echo, whose real Discord timestamp anchors
    //    conversation ordering (see userMessageTime below).
    const anchorResult = await getAnchorMessage(
      channel,
      isWeighInMode,
      isWeighInMode
        ? null
        : {
            channel,
            displayName,
            message,
            personality,
            personaId: userContext.personaId,
            guildId: context.guild?.id ?? null,
            incognito,
          }
    );

    if (!anchorResult.success) {
      await channel.send(anchorResult.error);
      return;
    }
    const anchorMessage = anchorResult.message;

    // Anchor conversation ordering to the echo's REAL Discord post time — NOT a pre-send
    // new Date(). The user row is persisted at the echo's createdAt (inside getAnchorMessage);
    // the assistant row derives echo.createdAt + 1ms. Sampling the time BEFORE the echo posted
    // stamped both rows ~80ms ahead of the echo's real snowflake, which the extended-context
    // merge — it sorts DB rows against bot-observed snapshot rows by their real snowflake time —
    // could then invert (assistant before user). Weigh-in posts no echo (synthetic anchor), so
    // it falls back to now(); there's no user row to order against there.
    const userMessageTime = isWeighInMode ? new Date() : anchorMessage.createdAt;

    // 7. Build full context with command invoker's identity (not anchor message author)
    const messageContent = isWeighInMode ? WEIGH_IN_MESSAGE : message;
    const buildResult = await buildChatContext({
      anchorMessage,
      personality,
      messageContent,
      extendedContextSettings,
      commandContext: context,
      isWeighInMode,
      incognito,
    });

    // 8. Submit job + register slash context. Result arrives via
    // handleSlashJobResult.
    await submitAndTrackJob({
      channel,
      personality,
      context: buildResult.context,
      characterSlug,
      isWeighInMode,
      personaId: buildResult.personaId,
      guildId: context.guildId,
      clientId: context.interaction.client.user?.id,
      userMessageTime,
      userId,
    });
  } catch (error) {
    logger.error({ err: error, characterSlug }, 'Error processing chat');
    await handleChatError(context);
  }
}

/**
 * `/chat` — chat one-on-one with a named character. Both args are
 * required (the message-required invariant is what makes Discord block the old
 * "omit message = weigh-in" ambiguity at the UI level).
 */
export async function handleChat(context: DeferredCommandContext): Promise<void> {
  const options = chatOptions(context.interaction);
  await runCharacterTurn(context, {
    characterArg: options.character(),
    message: options.message(),
    filters: { excludePrivate: false, onlyMine: false },
  });
}

/**
 * `/random` — pick a random accessible character. With a message it's
 * a chat; with no message the random pick reads the room (weigh-in).
 */
export async function handleRandom(context: DeferredCommandContext): Promise<void> {
  const options = randomOptions(context.interaction);
  await runCharacterTurn(context, {
    characterArg: null, // null forces the random pick in resolveCharacterSlug
    message: options.message(),
    filters: readRandomPickFilters(options),
    incognitoOption: options.incognito(),
  });
}

/**
 * `/chime-in character:` — have a named character react to the recent
 * conversation with no message from the invoker (weigh-in semantics: anonymous,
 * no persona attachment, no LTM read/write, no STM-reset epoch).
 *
 * The slug is a PARAMETER rather than read from the options here: `character`
 * is optional at the Discord layer now (the alternative is `tag`), so the
 * command surface owns the XOR and hands the resolved slug down. Reading a
 * nullable option here instead would silently fall through to a random pick.
 */
export async function handleChimeIn(
  context: DeferredCommandContext,
  characterSlug: string
): Promise<void> {
  const options = chimeInOptions(context.interaction);
  await runCharacterTurn(context, {
    characterArg: characterSlug,
    message: null, // no message → weigh-in mode
    filters: { excludePrivate: false, onlyMine: false },
    incognitoOption: options.incognito(),
  });
}

/**
 * Handle errors in chat command by sending error message to user
 */
async function handleChatError(context: DeferredCommandContext): Promise<void> {
  try {
    const { interaction } = context;
    if (interaction.replied || interaction.deferred) {
      await context.editReply({
        content: renderSpec(CATALOG.error.operationFailed('process the chat request')),
      });
    }
  } catch {
    const ch = context.channel;
    if (ch && 'send' in ch && typeof ch.send === 'function') {
      await ch.send(renderSpec(CATALOG.error.operationFailed('process the chat request')));
    }
  }
}
