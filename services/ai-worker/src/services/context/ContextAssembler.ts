/**
 * Worker-side context assembler (core surfaces).
 *
 * Re-derives the DB-derived portion of the job context from the raw assembly
 * envelope + the worker's own Prisma access, mirroring bot-client's
 * MessageContextBuilder steps 1–4: user upsert, persona resolution, timezone,
 * context epoch, channel-history hydration (with the BLOCK-denylist filter on
 * stored rows), extended-context user batch upserts + placeholder persona
 * resolution (shared implementation), the denylist filter on the live
 * extended-context copies, the history merge (shared implementation), and
 * reference enrichment
 * (dedup-vs-history + transcript append, shared kernels). Content rewriting
 * and cross-channel decoration land in the follow-on slices.
 *
 * Shared-implementation guarantee: `resolveExtendedContextPersonaIds`,
 * `mergeWithHistory`, and the reference-enrichment kernels are the SAME
 * common-types functions the legacy bot-side path calls, so the two paths
 * cannot drift during burn-in.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import { type ConversationMessage } from '@tzurot/common-types/types/conversationMessage';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import {
  type AttachmentMetadata,
  type GuildMemberInfo,
} from '@tzurot/common-types/types/schemas/discord';
import { type CrossChannelHistoryGroupEntry } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type RawAssemblyInputs } from '@tzurot/common-types/types/schemas/rawEnvelope';
import {
  recordActiveGuildInfo,
  recordParticipantGuildInfo,
  type GuildMemberInfoRecorder,
} from './guildInfoWriteThrough.js';
import {
  resolveSummonAnonymity,
  type SummonAnonymity,
} from '@tzurot/common-types/types/summon-anonymity';
import { resolveExtendedContextPersonaIds } from '@tzurot/common-types/utils/extendedContextPersonaResolver';
import { mergeWithHistory } from '@tzurot/common-types/utils/historyMerger';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { hydrateChannelHistory } from './channelHistoryHydration.js';
import { fromApiMessage } from './fromApiMessage.js';
import { countEntriesBeforeHead, logCacheBoundary } from './historyWindowTelemetry.js';
import type { PersonaResolver, UserService } from '@tzurot/identity';
import { rewriteRawContent, type RewrittenContent } from './contentRewriter.js';
import {
  applyDenylistToExtended,
  applyDenylistToGroups,
  type DeniedHistoryScope,
  withDeniedLiveMessageIds,
} from './denylistHistoryFilter.js';
import { enrichEnvelopeRefs } from './envelopeReferenceEnrichment.js';
import { filterCrossChannelGroupReferences } from './referenceScopeFilter.js';
import { renderCrossChannelHistory, toCrossChannelEntries } from './crossChannelRender.js';
import { recoverRelayEchoIdentities } from './relayEchoRecovery.js';
import { resolveAssemblyTimezone } from './assemblyTimezone.js';
import type { AssembledCore, ContextDataSource } from './types.js';
import { isOwnPersonaVoice } from '@tzurot/common-types/utils/ownVoice';
import { mayUsePast } from '@tzurot/common-types/utils/storedTurnMode';

const logger = createLogger('ContextAssembler');

/** Per-call assembly options (job-scoped values the deps can't carry). */
export interface AssembleCoreOptions {
  /**
   * Anchor for the reference time-fallback dedup window — the job's enqueue
   * timestamp. Undefined disables the time fallback (exact-id dedup only).
   */
  referenceDedupNowMs?: number;
  /**
   * STT fallback for extended-context voice transcripts the DB-first lookup
   * misses (never-persisted ambient voice). Returns the transcript text, or
   * null on failure (expired CDN url, no usable provider). Built by ContextStep
   * with the resolved `sttDispatch`; passing it as a callback keeps the
   * assembler decoupled from the audio/STT machinery (mirrors how the reference
   * retriever is a callback). Absent ⇒ DB-only re-resolution.
   */
  reTranscribeVoiceViaStt?: (attachment: AttachmentMetadata) => Promise<string | null>;
}

/**
 * Upper bound on extended-context voice transcripts re-resolved per turn. The
 * DB-first tier makes most resolutions cheap lookups, but this caps the
 * worst-case fan-out (incl. the STT fallback) so it can't dominate assembly
 * latency on a channel with many aged-out voice messages. 10 is ~2× headroom
 * over the typical extended-context voice count (a handful per window); raise it
 * only if real rooms routinely exceed that and lose tail transcripts.
 */
const EXTENDED_CONTEXT_VOICE_REDERIVE_CAP = 10;

export interface ContextAssemblerDeps {
  dataSource: ContextDataSource;
  userService: UserService;
  personaResolver: PersonaResolver;
  /**
   * Write-through sink for this turn's observed guild memberships.
   *
   * A separate dep rather than a method on `ContextDataSource`, which
   * documents itself as a read-only seam for DB-derived context and names
   * guild member info as envelope-carried. Both statements stay true: what is
   * persisted here is what the envelope already delivered, and the read seam
   * keeps its purity.
   */
  guildInfoRecorder: GuildMemberInfoRecorder;
}

/**
 * Convert an envelope-carried (wire-shape) extended-context message back to
 * the ConversationMessage shape the shared merge/resolution functions
 * operate on. Inverse of bot-client's toApiConversationMessage.
 *
 * The wire shape omits channelId/guildId (extended context is same-channel
 * by construction), so both are filled from the job here — `satisfies`
 * keeps the mapping structurally checked against ConversationMessage.
 */
export class ContextAssembler {
  constructor(private readonly deps: ContextAssemblerDeps) {}

  /**
   * Assemble the core surfaces. Throws on unexpected failures — deliberately:
   * this is the live context path, so an assembly error must surface as a real
   * job failure via the pipeline's try/catch rather than being swallowed here.
   */
  async assembleCore(
    jobContext: JobContext,
    personality: LoadedPersonality,
    configOverrides: ResolvedConfigOverrides | undefined,
    options?: AssembleCoreOptions
  ): Promise<AssembledCore> {
    const raw = jobContext.rawAssemblyInputs;
    if (raw === undefined) {
      throw new Error('[ContextAssembler] rawAssemblyInputs missing — envelope not enabled?');
    }
    const channelId = jobContext.channelId;
    if (channelId === undefined || channelId.length === 0) {
      throw new Error('[ContextAssembler] channelId missing from job context');
    }

    // Step 1: user upsert + persona resolution (the worker-side equivalent
    // of bot-client's resolveUserContext). displayName comes from the
    // envelope; falls back to the username for senders predating the field.
    const user = await this.deps.userService.getOrCreateUser(
      jobContext.userId,
      jobContext.userName ?? jobContext.userId,
      raw.rawAuthorDisplayName ?? jobContext.userName
    );
    if (user === null) {
      throw new Error(
        '[ContextAssembler] getOrCreateUser refused to provision (bot author or malformed id)'
      );
    }
    // Step 2: persona + timezone + context epoch. An incognito summon has no
    // persona arm, so the OUTPUT persona is null and the epoch is skipped — a
    // channel-scoped anonymous poke must not be bound by the invoking user's
    // persona-scoped STM reset (see helper).
    const { summon, contextEpoch } = await this.resolvePersonaContext(
      jobContext,
      personality.id,
      user.userId
    );
    const activePersonaId = summon.kind === 'personal' ? summon.activePersonaId : null;
    const activePersonaName = summon.kind === 'personal' ? summon.activePersonaName : null;
    const userTimezone = await resolveAssemblyTimezone(summon, user.userId, this.deps.dataSource);

    const { dbHistory, historyWindowMeta, cap, isolatedDm, deniedScope } =
      await hydrateChannelHistory({
        dataSource: this.deps.dataSource,
        jobContext,
        personality,
        configOverrides,
        channelId,
        contextEpoch,
      });

    // Step 4: envelope-carried extended context — batch-upsert the observed
    // users, resolve placeholder personaIds (shared impl, which also re-keys
    // the raw guild map to persona UUIDs), merge (shared impl). ABSENT raw
    // messages = the fetch didn't run bot-side.
    const { history, participantGuildInfo } = await this.mergeExtendedContext(
      raw,
      dbHistory,
      personality.id,
      {
        channelId,
        guildId: jobContext.serverId ?? null,
        activeUserId: user.userId,
      },
      { isolatedDm, deniedScope }
    );

    // Step 4.5: re-resolve transcripts for extended-context voice messages the
    // bot couldn't transcribe at fetch time (aged out of its Redis cache). The
    // transcript text the bot already produced lives in the DB for persisted
    // voice; STT only re-runs for never-persisted ambient voice. Mutates the
    // matching history messages in place before reference enrichment reads them.
    await this.injectExtendedContextVoiceTranscripts(
      history,
      raw.rawExtendedContextVoiceMessages,
      options
    );

    // Step 5: re-derive reference enrichment from the raw snapshots —
    // dedup against the just-assembled history, transcripts from OWN DB.
    const referencedMessages = await enrichEnvelopeRefs(this.deps, raw, history, options);

    // Step 6: content rewriting (links → user mentions → channels → roles),
    // skipped wholesale for an incognito summon to mirror the bot-side early
    // return (also avoids upserting mention users for an anonymous poke).
    // The merged history and the active persona scope the mention rewrite:
    // only the conversation's participants get the persona's preferred name.
    const rewritten = await this.rewriteContent(summon, raw, personality, history, {
      personaId: activePersonaId,
      personaName: activePersonaName,
    });

    // Step 7: cross-channel history — own DB fetch, environment names from the
    // envelope's cache map (the worker can't ask Discord), shared wire mapper,
    // same budget as the channel-history dbLimit. The persona-scoping gate lives
    // in the helper, which narrows on the summon union (see its doc).
    const crossChannelHistory = await this.assembleCrossChannel(jobContext, personality, summon, {
      crossChannelEnabled: configOverrides?.crossChannelHistoryEnabled === true,
      excludeChannelId: channelId,
      renderMode: configOverrides?.sameChannelRenderMode ?? 'both',
      limit: configOverrides?.crossChannelMaxMessages ?? cap,
      maxAgeSeconds: configOverrides?.maxAge ?? undefined,
      contextEpoch,
      deniedScope,
    });

    // Hoisted: an O(n) scan over the merged history, and the debug line below
    // is usually dropped at prod's log level — computing it inside both calls
    // would pay for it twice to emit it once.
    const entriesBeforeHead = countEntriesBeforeHead(history, historyWindowMeta.headRowId);

    logger.debug(
      {
        userInternalId: user.userId,
        activePersonaId,
        dbCount: dbHistory.length,
        mergedCount: history.length,
        referenceCount: referencedMessages?.length,
        crossChannelGroups: crossChannelHistory?.length,
        // History-window telemetry. `headRowId` is the falsifiable one: across
        // consecutive turns in one channel it should hold still for a whole
        // eviction chunk and then jump once.
        // How many merged entries sit AHEAD of the window's head row — the
        // event D4 named, since anything prepended past the head moves the real
        // cache boundary even when the head itself did not budge.
        //
        // Measured by locating the head, NOT as `history.length -
        // dbHistory.length`: `mergeWithHistory` collapses same-Discord-message
        // rows before appending, so that subtraction nets dedup drops against
        // extended additions and goes NEGATIVE when a user @-pings two
        // personalities and nothing is prepended.
        //
        // null = the head row is absent from the merged history (an empty
        // window, or a head the merge dropped), which is a distinct state from
        // "nothing was prepended" and should not be flattened into 0.
        extendedContextPrepended: entriesBeforeHead,
      },
      'Core context assembled'
    );

    logCacheBoundary(channelId, historyWindowMeta.headRowId, entriesBeforeHead);

    return {
      userInternalId: user.userId,
      activePersonaId,
      activePersonaName,
      userTimezone,
      contextEpoch,
      history,
      referencedMessages,
      messageContent: rewritten.messageContent,
      referencedChannels: rewritten.referencedChannels,
      crossChannelHistory,
      participantGuildInfo,
      activePersonaGuildInfo: raw.rawActiveGuildMemberInfo,
    };
  }

  /**
   * Resolve the persona and its context epoch. Weigh-in is an anonymous,
   * channel-scoped summon: the prompt must carry NO invoking-user persona, so
   * the OUTPUT persona goes null (mirroring the bot, which clears it in
   * chat.ts adjustContextForWeighIn). It must ALSO carry no context-epoch
   * cutoff — the epoch is the invoking user's persona-scoped STM-reset
   * (`/conversation reset`), which is the wrong granularity to bound a SHARED
   * channel the personality is asked to comment on. A recent personal reset
   * would otherwise silently truncate the channel history; there is no coarser
   * channel/server epoch to fall back to, so incognito applies none (maxAge is
   * the only bound). The persona is still resolved (its cache-populating read
   * is harmless), but the OUTPUT persona + its epoch lookup are bundled into
   * the returned `SummonAnonymity` — an incognito summon has no persona arm, so
   * the epoch is skipped and downstream can't read a persona that isn't there.
   */
  private async resolvePersonaContext(
    jobContext: JobContext,
    personalityId: string,
    internalUserId: string
  ): Promise<{ summon: SummonAnonymity; contextEpoch: Date | undefined }> {
    const personaResult = await this.deps.personaResolver.resolve(jobContext.userId, personalityId);
    // Anonymity (incognito), not framing (isWeighIn): a personal summon keeps its
    // persona + STM epoch even with weigh-in framing. The resolver owns the
    // `incognito ?? isWeighIn` default so it lives in exactly one place.
    const summon = resolveSummonAnonymity(jobContext, {
      activePersonaId: personaResult.config.personaId,
      activePersonaName: personaResult.config.preferredName,
    });
    const contextEpoch =
      summon.kind === 'personal'
        ? await this.deps.dataSource.getContextEpoch(
            internalUserId,
            personalityId,
            summon.activePersonaId
          )
        : undefined;
    return { summon, contextEpoch };
  }

  /**
   * Content rewriting through the shared kernels — an incognito summon passes
   * the raw content through untouched, avoiding mention-user upserts. A personal
   * summon rewrites mentions like a normal chat, scoped to the assembled
   * history's participants plus the active speaker.
   */
  private async rewriteContent(
    summon: SummonAnonymity,
    raw: RawAssemblyInputs,
    personality: LoadedPersonality,
    history: ConversationMessage[],
    active: { personaId: string | null; personaName: string | null }
  ): Promise<RewrittenContent> {
    if (summon.kind === 'incognito') {
      return {
        messageContent: raw.rawMessageContent,
        referencedChannels: undefined,
      };
    }
    return rewriteRawContent({
      raw,
      rawReferences: raw.rawReferencedMessages,
      personalityId: personality.id,
      history,
      activePersona: { id: active.personaId, name: active.personaName },
      deps: {
        getOrCreateUser: (discordId, username, displayName, bio, isBot) =>
          this.deps.userService.getOrCreateUser(discordId, username, displayName, bio, isBot),
        resolvePersona: async (discordUserId, pid) => {
          const result = await this.deps.personaResolver.resolve(discordUserId, pid);
          return {
            personaId: result.config.personaId,
            preferredName: result.config.preferredName,
          };
        },
        findUserByDiscordId: discordId => this.deps.dataSource.findUserByDiscordId(discordId),
      },
    });
  }

  /**
   * Fetch + decorate + serialize cross-channel history. Environment names
   * come from the envelope's knownChannelEnvironments map; channels missing
   * from it (lazily-cached threads, post-capture renames) degrade to the
   * shared fallback environment — an accepted divergence vs the bot's
   * live-fetch decoration.
   */
  private async assembleCrossChannel(
    jobContext: JobContext,
    personality: LoadedPersonality,
    summon: SummonAnonymity,
    opts: {
      crossChannelEnabled: boolean;
      /** The narrowed current-channel id from assembleCore's guard. */
      excludeChannelId: string;
      renderMode: ResolvedConfigOverrides['sameChannelRenderMode'];
      limit: number;
      maxAgeSeconds: number | undefined;
      contextEpoch: Date | undefined;
      deniedScope: DeniedHistoryScope | undefined;
    }
  ): Promise<CrossChannelHistoryGroupEntry[] | undefined> {
    // Cross-channel history and the persona are a unit: it's persona-scoped, so
    // it's enabled for ANY personal summon (including a personal weigh-in) and
    // impossible for an incognito one (no persona to scope it to). Narrowing on
    // `summon.kind === 'personal'` makes `summon.activePersonaId` non-null BY
    // TYPE below — "cross-channel with a null persona" is unrepresentable by
    // type, no runtime guard needed. Framing (`isWeighIn`) is
    // deliberately not part of this decision. Undefined when disabled or an
    // anonymous summon (payload parity with the bot path); [] when enabled but
    // nothing eligible. A `/memory incognito` turn still reads cross-channel
    // history: its mode has `usesPast` on (api-gateway turnModeResolver).
    // A turn whose mode does not allow reading the past (`usesPast` off, or the
    // mode absent) reads no other channel. The `summon.kind` narrowing stays in
    // the guard because it is what makes `summon.activePersonaId` non-null.
    if (
      !opts.crossChannelEnabled ||
      !mayUsePast(jobContext.turnMode) ||
      summon.kind !== 'personal'
    ) {
      return undefined;
    }
    const groups = await this.deps.dataSource.getCrossChannelHistory({
      personaId: summon.activePersonaId,
      personalityId: personality.id,
      excludeChannelId: opts.excludeChannelId,
      limit: opts.limit,
      maxAgeSeconds: opts.maxAgeSeconds,
      contextEpoch: opts.contextEpoch,
    });

    const envByChannelId = jobContext.rawAssemblyInputs?.knownChannelEnvironments ?? {};
    const mapped = toCrossChannelEntries(
      filterCrossChannelGroupReferences(applyDenylistToGroups(groups, opts.deniedScope)),
      envByChannelId
    );
    return renderCrossChannelHistory(mapped, {
      mode: opts.renderMode,
      responderPersonalityId: personality.id,
      fetchSummaries: (id, triggerIds) =>
        this.deps.dataSource.getUsableAssistantSummariesByTriggerIds(id, triggerIds),
    });
  }

  /**
   * Steps the envelope's extended context through upsert → resolve → merge,
   * and writes through the guild memberships it observed on the way.
   *
   * `isolatedDm` drops the extended-context messages wholesale (see the note
   * at the `rawMessages` binding below); the write-throughs are unaffected.
   */
  private async mergeExtendedContext(
    raw: RawAssemblyInputs,
    dbHistory: ConversationMessage[],
    personalityId: string,
    location: { channelId: string; guildId: string | null; activeUserId: string },
    {
      isolatedDm,
      deniedScope,
    }: { isolatedDm: boolean; deniedScope: DeniedHistoryScope | undefined }
  ): Promise<{
    history: ConversationMessage[];
    participantGuildInfo: Record<string, GuildMemberInfo> | undefined;
  }> {
    // Both write-throughs live here because this is where the envelope's
    // observations are unpacked. The active speaker's rides the TRIGGERING
    // message rather than the fetch window, so it lands even on the early
    // return below — a turn with no extended context still observed its own
    // author.
    // Dispatched, not awaited: nothing this turn reads the stored value — the
    // envelope already carries the live one — so blocking generation on a
    // cache write buys nothing. A lost write costs exactly one more turn of
    // the flicker this module exists to remove, and the next observation
    // heals it. (`referencePersistence` awaits its fail-soft write for the
    // opposite reason: losing that one loses durable data.)
    void recordActiveGuildInfo(
      this.deps.guildInfoRecorder,
      location.guildId,
      location.activeUserId,
      raw.rawActiveGuildMemberInfo
    ).catch((err: unknown) => {
      logger.warn({ err, userId: location.activeUserId }, 'Active guild-info write-through failed');
    });

    // Under DM isolation the live-channel read is dropped wholesale. It is a
    // Discord fetch, not a DB read, so the personality predicate the DB half
    // applies never touched it — and the shared merger dedups by Discord
    // message id alone, so a sibling character's replies no longer collide
    // with the (now personality-scoped) DB rows and would be APPENDED rather
    // than deduped away. Emptying the input rather than bypassing the call
    // routes the skip through the same no-messages early return below, so both
    // guild-info write-throughs and the ABSENT-vs-EMPTY participant map keep
    // behaving exactly as they already do on that path. Pinned by the DM/guild
    // seam pair in `ContextAssembler.test.ts`.
    const rawMessages = isolatedDm ? undefined : raw.rawExtendedContextMessages;
    if (rawMessages === undefined || rawMessages.length === 0) {
      // No extended-context messages to merge, but the guild map can still be
      // present (e.g. {} = fetch ran in a guild, observed no member data).
      // Return the cloned unremapped map rather than undefined: with no
      // messages there are no `discord:*` keys to remap, so unremapped IS the
      // resolved form — and it preserves the ABSENT (undefined) vs EMPTY ({})
      // distinction the ContextStep adopt-guard depends on.
      return {
        history: dbHistory,
        participantGuildInfo:
          raw.rawParticipantGuildInfo !== undefined
            ? structuredClone(raw.rawParticipantGuildInfo)
            : undefined,
      };
    }

    const usersToResolve = [
      ...(raw.rawExtendedContextUsers ?? []),
      ...(raw.rawReactorUsers ?? []),
    ].map(u => ({
      discordId: u.discordId,
      username: u.username,
      displayName: u.displayName,
      // The envelope builder presence-encodes this field (isBot: true when a
      // bot, omitted otherwise), so absent ⇒ human — `?? false` reconstructs
      // the builder's contract exactly, not a lossy default.
      isBot: u.isBot ?? false,
    }));

    const messages = rawMessages.map(m => fromApiMessage(m, location.channelId, location.guildId));

    // Extended-context assistant messages arrive attributed by webhook display
    // name (which two personalities can share). Remap to the personality's `name` via the
    // bot-resolved personalityId so the chat log keeps them distinct.
    await this.remapExtendedContextPersonalityNames(messages);

    // The shared resolver remaps the guild map's `discord:*` keys to persona
    // UUIDs IN PLACE — clone so the job's envelope object stays pristine.
    // When no users resolve, the bot keeps its unremapped map; returning the
    // clone unremapped mirrors that exactly (parity by construction).
    const participantGuildInfo =
      raw.rawParticipantGuildInfo !== undefined
        ? structuredClone(raw.rawParticipantGuildInfo)
        : undefined;

    let userMap = new Map<string, string>();
    if (usersToResolve.length > 0) {
      userMap = await this.deps.userService.getOrCreateUsersInBatch(usersToResolve);
      // BEFORE the resolver remaps the map's keys in place: the raw map is
      // keyed by `discord:<snowflake>`, and `userMap` turns exactly those into
      // internal user ids. Doing it after the remap would mean persona ids,
      // which are the wrong key for a fact about a HUMAN in a guild — and
      // recovering the human from a persona would cost a query this ordering
      // avoids entirely.
      //
      // Dispatched rather than awaited, like the active write above — and
      // handed its own shallow copy of the key space rather than
      // `raw.rawParticipantGuildInfo` itself. Passing the original would be
      // safe today, because the remap below rewrites the structuredClone and
      // never the raw map; copying makes it safe BY CONSTRUCTION instead, so a
      // future edit that starts remapping in place cannot silently race a
      // write still in flight. Values stay shared by reference, which is
      // correct — the remap moves keys, never the GuildMemberInfo objects.
      void recordParticipantGuildInfo(
        this.deps.guildInfoRecorder,
        raw.rawParticipantGuildInfo === undefined ? undefined : { ...raw.rawParticipantGuildInfo },
        location.guildId,
        userMap
      ).catch((err: unknown) => {
        logger.warn({ err }, 'Participant guild-info write-through failed');
      });
    }
    // Runs even with nobody to provision: it also strips `discord:` placeholders,
    // which a join line or a bot-authored message carries with no user to resolve.
    await resolveExtendedContextPersonaIds(
      messages,
      userMap,
      personalityId,
      this.deps.personaResolver,
      participantGuildInfo
    );

    // Recover the human behind relay-echoes AFTER persona resolution (which strips
    // their unresolvable bot personaId to ''), so they re-unify with the human's
    // direct messages instead of fragmenting under the bot's webhook name.
    await recoverRelayEchoIdentities(messages, this.deps.dataSource);

    // BLOCK denylist on the LIVE copies: after relay-echo recovery (which can
    // attach a denied persona) and before the merge. The stored rows were
    // already dropped from `dbHistory`, so the merge would otherwise append
    // their live copies as new messages — the scope's message ids close that. A
    // live copy whose stored row lies outside the window is caught by a message-id lookup.
    const liveScope = await withDeniedLiveMessageIds(deniedScope, this.deps.dataSource, messages);
    const permitted = applyDenylistToExtended(messages, liveScope);

    return { history: mergeWithHistory(permitted, dbHistory), participantGuildInfo };
  }

  /**
   * Overwrite extended-context assistant messages' `personalityName` with the
   * personality `name` resolved from `personalityId`. The bot-side fetcher
   * can only derive the webhook display name, which two personalities may share;
   * `name` is what disambiguates them in the chat log (more distinguishing than
   * displayName, though itself not unique). Messages without
   * a resolved personalityId (registry miss) keep the display-name attribution.
   */
  private async remapExtendedContextPersonalityNames(
    messages: ConversationMessage[]
  ): Promise<void> {
    const ids = [
      ...new Set(
        messages
          .filter(m => m.role === MessageRole.Assistant)
          .map(m => m.personalityId)
          .filter((id): id is string => id !== undefined && id.length > 0)
      ),
    ];
    if (ids.length === 0) {
      return;
    }
    const nameById = await this.deps.dataSource.getPersonalityNamesByIds(ids);
    for (const message of messages) {
      if (message.role !== MessageRole.Assistant || message.personalityId === undefined) {
        continue;
      }
      const resolvedName = nameById.get(message.personalityId);
      if (resolvedName !== undefined && resolvedName.length > 0) {
        message.personalityName = resolvedName;
      }
    }
  }

  /**
   * Re-resolve transcripts for extended-context voice messages the bot shipped
   * unresolved (`rawExtendedContextVoiceMessages` — cache miss at fetch time),
   * and inject them onto the matching history messages in place. Bounded +
   * parallelized; skips any message that already carries a transcript (a cache
   * HIT shipped its text on the message itself).
   */
  private async injectExtendedContextVoiceTranscripts(
    history: ConversationMessage[],
    voiceRefs: AttachmentMetadata[] | undefined,
    options: AssembleCoreOptions | undefined
  ): Promise<void> {
    if (voiceRefs === undefined || voiceRefs.length === 0) {
      return;
    }
    // The refs arrive in collector order — OLDEST-first (bot-client reverses only
    // the `messages` array before shipping, not the attachment lists). Take the
    // newest TAIL so the cap, when it bites, keeps the most-recent unresolved voice
    // — the right priority for room awareness. (slice(-n) returns the whole array
    // when there are fewer than n, so no length guard is needed.)
    if (voiceRefs.length > EXTENDED_CONTEXT_VOICE_REDERIVE_CAP) {
      // Operational signal: a high-activity voice channel silently loses the
      // oldest transcripts under the cap; log so it's traceable.
      logger.info(
        { total: voiceRefs.length, cap: EXTENDED_CONTEXT_VOICE_REDERIVE_CAP },
        'Extended-context voice cap reached; oldest unresolved transcripts dropped'
      );
    }
    const capped = voiceRefs.slice(-EXTENDED_CONTEXT_VOICE_REDERIVE_CAP);
    await Promise.all(
      capped.map(async ref => {
        const sourceId = ref.sourceDiscordMessageId;
        if (sourceId === undefined || sourceId.length === 0) {
          return;
        }
        const target = history.find(m => (m.discordMessageId ?? []).includes(sourceId));
        // Skip the bot's own (assistant) voice output: its transcript would just
        // duplicate the message text, and the chat-log renderer drops assistant
        // transcripts anyway — so re-resolving one is a wasted STT call.
        if (isOwnPersonaVoice(target?.role)) {
          return;
        }
        // Only re-resolve when the message lacks a transcript — a cache HIT
        // shipped its transcript on the message metadata already. The pre-await
        // guard is race-safe because Discord allows one audio attachment per voice
        // message, so the collector ships at most one ref per sourceDiscordMessageId
        // — no two concurrent tasks target the same message.
        if (target === undefined || (target.messageMetadata?.voiceTranscripts?.length ?? 0) > 0) {
          return;
        }
        try {
          // resolveVoiceTranscript never returns an empty string (both tiers guard
          // length), so a non-null result is always a usable transcript.
          const transcript = await this.resolveVoiceTranscript(sourceId, ref, options);
          if (transcript !== null) {
            target.messageMetadata = { ...target.messageMetadata, voiceTranscripts: [transcript] };
          }
        } catch (err) {
          // These transcripts are optional enhancements to existing history
          // messages. A single failure — most plausibly a DB error in the
          // resolve path's getMessageByDiscordId tier (the STT tier already
          // degrades to null internally) — must skip this one ref, never reject
          // the Promise.all and abort context assembly for the whole job.
          logger.warn(
            { err, sourceId },
            'Extended-context voice transcript re-resolution failed; leaving the message transcript-less'
          );
        }
      })
    );
  }

  /**
   * DB-first, STT-fallback transcript resolution for one extended-context voice
   * message. The persisted row's content IS the transcript (identical to the
   * reference retriever) — cheap and always preferred; STT only re-runs for
   * never-persisted ambient voice the bot transcribed for display but never
   * stored. Returns null when neither yields text (graceful: no transcript).
   */
  private async resolveVoiceTranscript(
    discordMessageId: string,
    attachment: AttachmentMetadata,
    options: AssembleCoreOptions | undefined
  ): Promise<string | null> {
    // Same DB tier as the reference retriever (the `retrieveTranscript` closure in
    // `enrichEnvelopeRefs`, envelopeReferenceEnrichment.ts): both do
    // getMessageByDiscordId → row.content. Kept as
    // separate sites because that closure binds its own dedup window; if the DB
    // access pattern changes, update both.
    const row = await this.deps.dataSource.getMessageByDiscordId(discordMessageId);
    if (row?.content !== undefined && row.content.length > 0) {
      return row.content;
    }
    return (await options?.reTranscribeVoiceViaStt?.(attachment)) ?? null;
  }
}
