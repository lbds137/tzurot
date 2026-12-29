/**
 * Internal route manifest — service-to-service endpoints.
 *
 * Mounted at `/api/internal/*`. The route-prefix cutover is complete: the
 * legacy aggregator mounts (`/ai/*`, `/internal/*`, and the old `/user/*`
 * and `/admin/*` paths) are gone; these are the only live URLs.
 *
 * No human actor — these routes are called by bot-client (or another tzurot
 * service) using only `X-Service-Auth`. The generated `ServiceClient` methods
 * never accept an `actor` argument.
 *
 * Audience invariant: every entry below has `audience: 'internal'` and
 * `serviceOnly: true`. The manifest-invariant test enforces.
 */

import { z } from 'zod';
import { MODEL_MODALITIES } from '@tzurot/common-types/constants/ai';
import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import { PROXY_REPOST, TIMEOUTS, VALIDATION_TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { DiagnosticUpdateSchema } from '@tzurot/common-types/schemas/api/admin';
import {
  ReleaseBroadcastDeliveriesInputSchema,
  ReleaseBroadcastDeliveriesResponseSchema,
  ReleaseBroadcastPendingInputSchema,
  ReleaseBroadcastPendingResponseSchema,
  ReleaseReconcileInputSchema,
  ReleaseReconcileResponseSchema,
} from '@tzurot/common-types/schemas/api/broadcast';
import { AdminSettingsSchema } from '@tzurot/common-types/schemas/api/adminSettings';
import {
  AiConfirmDeliveryResponseSchema,
  AiGenerateResponseSchema,
  AiJobStatusResponseSchema,
  AiTranscribeResponseSchema,
} from '@tzurot/common-types/schemas/api/ai';
import { GetChannelSettingsResponseSchema } from '@tzurot/common-types/schemas/api/channel';
import { DenylistCacheResponseSchema } from '@tzurot/common-types/schemas/api/denylist';
import { DiagnosticUpdateResponseSchema } from '@tzurot/common-types/schemas/api/diagnostic';
import {
  ConversationSyncRequestSchema,
  ConversationSyncResponseSchema,
  ReportDeletedMessagesRequestSchema,
  ReportDeletedMessagesResponseSchema,
  SettleDeferredRepostsResponseSchema,
  DmSessionSetRequestSchema,
  DmSessionSetResponseSchema,
  GuildMemberInfoRecordRequestSchema,
  GuildMemberInfoRecordResponseSchema,
  GuildMemberInfoRemoveRequestSchema,
  GuildMemberInfoRemoveResponseSchema,
  StampUserActivityRequestSchema,
  StampUserActivityResponseSchema,
  StampUserDmUndeliverableRequestSchema,
  StampUserDmUndeliverableResponseSchema,
  RecordCommandEventRequestSchema,
  RecordCommandEventResponseSchema,
  ExportSmokeStartRequestSchema,
  ExportSmokeStartResponseSchema,
  ExportSmokeStatusRequestSchema,
  ExportSmokeStatusResponseSchema,
  LoadPersonalityInternalResponseSchema,
  MessagePersonalityResponseSchema,
  PersistAssistantMessageRequestSchema,
  PersistAssistantMessageResponseSchema,
  PatchForwardedOriginRequestSchema,
  PatchForwardedOriginResponseSchema,
  PersistUserMessageRequestSchema,
  PersistUserMessageResponseSchema,
  RecentUsersResponseSchema,
  RoutingContextRequestSchema,
  RoutingContextResponseSchema,
  SecretRotationStatusResponseSchema,
  PresetChangeNoticeAckRequestSchema,
  PresetChangeNoticeAckResponseSchema,
} from '@tzurot/common-types/schemas/api/internal';
import { ModelsListResponseSchema } from '@tzurot/common-types/schemas/api/models';
import { TranscribeRequestSchema } from '@tzurot/common-types/schemas/api/transcribe';
import { generateRequestSchema } from '@tzurot/common-types/types/schemas/generation';

// generateRequestSchema lives under the `types/schemas/` module rather than
// the `schemas/api/` barrel (it predates the API-schema reorganization). The
// route-manifest treats them uniformly via the import below.

import type { RouteDef } from './types.js';
import { internalRetentionRoutes } from './internalRetention.js';
import { internalModeEndedRoutes } from './internalModeEnded.js';
import { internalMessageEditsRoutes } from './internalMessageEdits.js';

/**
 * The internal route registry. Each entry is declared `as const satisfies RouteDef`
 * so TypeScript preserves literal types (id, audience, method, path) for the
 * manifest-invariant tests AND the generator's string-template emission.
 *
 * Retention routes live in `internalRetention.ts`, merged in below — split
 * purely for the max-lines budget (see that file's header, and
 * `routes/user/index.ts` for the precedent).
 */
const baseInternalRoutes = {
  /**
   * POST /api/internal/ai/generate
   * Submits an async AI generation job.
   */
  aiGenerate: {
    audience: 'internal',
    method: 'post',
    path: '/ai/generate',
    id: 'aiGenerate',
    input: generateRequestSchema,
    output: AiGenerateResponseSchema,
    serviceOnly: true,
    // Historical headroom from when the handler downloaded extended-context
    // attachments synchronously; that work moved to ai-worker, so submit is
    // enqueue-only now. See AI_GENERATE_SUBMIT's doc for the lowering note.
    timeoutMs: TIMEOUTS.AI_GENERATE_SUBMIT,
  },

  /**
   * POST /api/internal/ai/transcribe
   * Submits an audio transcription job. The generated client posts to the bare
   * path (no `?wait=true`), so it returns as soon as the job is enqueued; the
   * synchronous long-poll form is a raw-fetch caller in bot-client.
   */
  aiTranscribe: {
    audience: 'internal',
    method: 'post',
    path: '/ai/transcribe',
    id: 'aiTranscribe',
    input: TranscribeRequestSchema,
    output: AiTranscribeResponseSchema,
    serviceOnly: true,
  },

  /**
   * GET /api/internal/ai/job/:jobId
   * BullMQ job introspection — debugging endpoint.
   */
  aiJobStatus: {
    audience: 'internal',
    method: 'get',
    path: '/ai/job/:jobId',
    id: 'aiJobStatus',
    params: { jobId: z.string() },
    output: AiJobStatusResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
  },

  /**
   * POST /api/internal/ai/job/:jobId/confirm-delivery
   * Bot-client acknowledges the job result was delivered to Discord. Idempotent.
   */
  aiConfirmDelivery: {
    audience: 'internal',
    method: 'post',
    path: '/ai/job/:jobId/confirm-delivery',
    id: 'aiConfirmDelivery',
    params: { jobId: z.string() },
    output: AiConfirmDeliveryResponseSchema,
    serviceOnly: true,
  },

  /**
   * DM worker's stall-rerun guard: returns the subset of a batch's delivery
   * rows still pending, so a re-run batch never double-DMs.
   */
  releaseBroadcastPending: {
    audience: 'internal',
    method: 'post',
    path: '/release-broadcast/:releaseId/pending',
    id: 'releaseBroadcastPending',
    params: { releaseId: z.string().uuid() },
    input: ReleaseBroadcastPendingInputSchema,
    output: ReleaseBroadcastPendingResponseSchema,
    serviceOnly: true,
  },

  /**
   * DM worker reports per-recipient delivery outcomes. Idempotent
   * (pending→terminal transitions only); auto-disables notifyEnabled on a
   * user's second consecutive permanent failure.
   */
  releaseBroadcastDeliveries: {
    audience: 'internal',
    method: 'post',
    path: '/release-broadcast/:releaseId/deliveries',
    id: 'releaseBroadcastDeliveries',
    params: { releaseId: z.string().uuid() },
    input: ReleaseBroadcastDeliveriesInputSchema,
    output: ReleaseBroadcastDeliveriesResponseSchema,
    serviceOnly: true,
  },

  /**
   * Release reconcile sweep: compares the GitHub releases API against
   * release_announcements and announces anything missing (bounded lookback).
   * Called hourly by ai-worker's scheduled job; doubles as the manual
   * catch-up lever for a release the hourly window aged out.
   */
  releaseBroadcastReconcile: {
    audience: 'internal',
    method: 'post',
    path: '/release-broadcast/reconcile',
    id: 'releaseBroadcastReconcile',
    input: ReleaseReconcileInputSchema,
    output: ReleaseReconcileResponseSchema,
    serviceOnly: true,
    timeoutMs: 30_000,
    externalCallBudgetMs: VALIDATION_TIMEOUTS.EXTERNAL_GITHUB_API_CALL,
  },

  /**
   * POST /api/internal/channel/dm-session/set
   * Bot-client records the active personality for a DM channel after
   * multi-tag selection.
   */
  setDmSession: {
    audience: 'internal',
    method: 'post',
    path: '/channel/dm-session/set',
    id: 'setDmSession',
    input: DmSessionSetRequestSchema,
    output: DmSessionSetResponseSchema,
    serviceOnly: true,
  },

  /**
   * POST /api/internal/guild-member-info
   * Bot-client reports a `guildMemberUpdate` so the stored last-known
   * membership refreshes at the moment a role/nickname/colour changes,
   * rather than the next time that person happens to be fetched.
   */
  recordGuildMemberInfo: {
    audience: 'internal',
    method: 'post',
    path: '/guild-member-info',
    id: 'recordGuildMemberInfo',
    input: GuildMemberInfoRecordRequestSchema,
    output: GuildMemberInfoRecordResponseSchema,
    serviceOnly: true,
  },

  /**
   * DELETE /api/internal/guild-member-info
   * Bot-client reports a `guildMemberRemove` so the departed member's stored
   * membership stops rendering in `<participants>`. Deletion on an explicit
   * end-of-membership event, never a clock: a TTL over these rows would
   * reintroduce the flicker the table exists to stop. This request's identity
   * rides in the JSON body rather than the path, deliberately: it carries the
   * same `guildId` + `discordUserId` identity pair the record route takes,
   * rather than splitting a composite key across the path. `callGateway`
   * (`clients/transport.ts`) serializes a body for every method with no
   * DELETE special-case, so this costs nothing extra at the transport layer.
   */
  removeGuildMemberInfo: {
    audience: 'internal',
    method: 'delete',
    path: '/guild-member-info',
    id: 'removeGuildMemberInfo',
    input: GuildMemberInfoRemoveRequestSchema,
    output: GuildMemberInfoRemoveResponseSchema,
    serviceOnly: true,
  },

  /**
   * POST /api/internal/users/activity
   * Fire-and-forget retention activity stamp for pure-client slash commands
   * (e.g. /help) that never reach the gateway; refreshes last_active_at and
   * clears dm_undeliverable_since for the user.
   */
  stampUserActivity: {
    audience: 'internal',
    method: 'post',
    path: '/users/activity',
    id: 'stampUserActivity',
    input: StampUserActivityRequestSchema,
    output: StampUserActivityResponseSchema,
    serviceOnly: true,
  },

  /**
   * POST /api/internal/users/dm-undeliverable
   * Records a permanent persona-DM delivery failure so per-user
   * unreachability stays fresh for the retention purge — the same signal a
   * release blast produces via the notify pipeline.
   */
  stampUserDmUndeliverable: {
    audience: 'internal',
    method: 'post',
    path: '/users/dm-undeliverable',
    id: 'stampUserDmUndeliverable',
    input: StampUserDmUndeliverableRequestSchema,
    output: StampUserDmUndeliverableResponseSchema,
    serviceOnly: true,
  },

  /**
   * GET /api/internal/conversation/message-personality
   * Looks up the personality that owns a given Discord message ID, by query
   * param. Used by bot-client's reply-resolution path.
   *
   * Currently mounted at /user/conversation/message-personality but has no
   * human-actor auth — the manifest reclassifies it as internal so the
   * audience matches what the auth contract actually is.
   */
  lookupPersonalityFromMessage: {
    audience: 'internal',
    method: 'get',
    path: '/conversation/message-personality',
    id: 'lookupPersonalityFromMessage',
    query: {
      discordMessageId: z.string(),
      // Only the context-menu resolver sends this; it gates the legacy evidence query.
      // The wire carries strings ('true'/'false'); direct booleans pass through for
      // direct-handler calls; everything else maps to false.
      includeIncognitoEvidence: z
        .preprocess(v => (typeof v === 'boolean' ? v : v === 'true'), z.boolean())
        .optional(),
    },
    output: MessagePersonalityResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
    timeoutMs: TIMEOUTS.GATEWAY_RPC,
  },

  /**
   * POST /api/internal/conversation/assistant-message
   * Bot-client persists the assistant turn after Discord delivery succeeds
   * (the gateway derives the deterministic row id, +1ms timestamp, and token
   * count). Idempotent against replays — a redelivery resolves to the same
   * deterministic id, an existing row is compared rather than overwritten,
   * and `matched: false` flags content drift between attempts.
   */
  persistAssistantMessage: {
    audience: 'internal',
    method: 'post',
    path: '/conversation/assistant-message',
    id: 'persistAssistantMessage',
    input: PersistAssistantMessageRequestSchema,
    output: PersistAssistantMessageResponseSchema,
    serviceOnly: true,
  },

  /**
   * POST /api/internal/conversation/user-message
   * Bot-client persists the trigger user message synchronously BEFORE job
   * submission (a user message is a Discord event — the gateway is the
   * Discord-event data authority; pre-submission ordering means the next
   * message's history query always sees this row). Idempotent
   * upsert-with-compare, mirroring the assistant-message endpoint.
   */
  persistUserMessage: {
    audience: 'internal',
    method: 'post',
    path: '/conversation/user-message',
    id: 'persistUserMessage',
    input: PersistUserMessageRequestSchema,
    output: PersistUserMessageResponseSchema,
    serviceOnly: true,
  },

  /**
   * POST /api/internal/conversation/forwarded-origin
   * Backfills a forwarded message's recovered origin onto its already-persisted
   * user row. Separate from the persist because resolving the original costs
   * Discord REST round-trips, and those must not sit on the path that gates AI
   * job submission. Fire-and-forget from bot-client: a miss is logged, never
   * retried, and never surfaced to the user.
   */
  patchForwardedOrigin: {
    audience: 'internal',
    method: 'post',
    path: '/conversation/forwarded-origin',
    id: 'patchForwardedOrigin',
    input: PatchForwardedOriginRequestSchema,
    output: PatchForwardedOriginResponseSchema,
    serviceOnly: true,
  },

  /**
   * POST /api/internal/conversation/sync
   * Opportunistic edit/delete sync: bot-client ships its fetched Discord
   * snapshot; the gateway diffs against DB state and applies content updates
   * + soft-deletes. Idempotent — an already-applied snapshot
   * yields { updated: 0, deleted: 0 }. The budget is for the PluralKit
   * lookups the delete pass may make before it forgets a missing message.
   */
  syncConversation: {
    audience: 'internal',
    method: 'post',
    path: '/conversation/sync',
    id: 'syncConversation',
    input: ConversationSyncRequestSchema,
    output: ConversationSyncResponseSchema,
    serviceOnly: true,
    timeoutMs: GATEWAY_TIMEOUTS.WRITE,
    externalCallBudgetMs: PROXY_REPOST.LOOKUP_BUDGET_MS,
  },

  /**
   * POST /api/internal/conversation/messages-deleted
   * Live Discord message deletion report: bot-client forwards batched
   * MESSAGE_DELETE / MESSAGE_DELETE_BULK ids (and optional absence evidence
   * without message content when judging user rows against PluralKit reposts).
   * The budget matches `syncConversation` for PluralKit lookups.
   */
  reportDeletedMessages: {
    audience: 'internal',
    method: 'post',
    path: '/conversation/messages-deleted',
    id: 'reportDeletedMessages',
    input: ReportDeletedMessagesRequestSchema,
    output: ReportDeletedMessagesResponseSchema,
    serviceOnly: true,
    timeoutMs: GATEWAY_TIMEOUTS.WRITE,
    externalCallBudgetMs: PROXY_REPOST.LOOKUP_BUDGET_MS,
  },

  /**
   * POST /api/internal/conversation/settle-deferred-reposts
   * Hourly settlement sweep for deferred PluralKit-missing user rows: re-judges
   * deferred rows without a Discord snapshot, keeping reposted messages and
   * forgetting definitively-deleted or aged-out rows.
   */
  settleDeferredReposts: {
    audience: 'internal',
    method: 'post',
    path: '/conversation/settle-deferred-reposts',
    id: 'settleDeferredReposts',
    input: z.object({}),
    output: SettleDeferredRepostsResponseSchema,
    serviceOnly: true,
    timeoutMs: 60_000,
    externalCallBudgetMs: PROXY_REPOST.DEFERRED_SWEEP_LOOKUP_BUDGET_MS,
  },

  /**
   * GET /api/internal/personality/load
   * Routing read: resolves a personality by name/slug/alias/UUID with
   * loadPersonality's access-control semantics. Pre-job routing paths
   * (mention parsing, reply resolution, activation) consume this once
   * bot-client stops reading the DB directly; misses return
   * { personality: null } with 200 because mention candidates routinely miss.
   */
  loadPersonalityInternal: {
    audience: 'internal',
    method: 'get',
    path: '/personality/load',
    id: 'loadPersonalityInternal',
    // Caps mirror the handler's enforced schema (varchar(255) name columns,
    // 32-char snowflake headroom) so the manifest documents the real contract.
    query: { nameOrId: z.string().min(1).max(255), userId: z.string().max(32).optional() },
    output: LoadPersonalityInternalResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
    timeoutMs: TIMEOUTS.GATEWAY_RPC,
  },

  /**
   * POST /api/internal/v1/routing-context
   * Hot-path routing read: resolves the per-(user, personality) routing facts a
   * message needs before job dispatch — internal user UUID, active persona
   * (override → default cascade), persona display name, timezone, STM
   * context-epoch — and provisions the user + default persona on first contact
   * (idempotent upsert keyed on discordId, hence POST not GET). Consolidated
   * because the reads are sequentially dependent; one round-trip replaces the
   * ~4 serialized hops per-read routes would cost on the hottest path.
   */
  routingContextCreate: {
    audience: 'internal',
    method: 'post',
    path: '/v1/routing-context',
    id: 'routingContextCreate',
    input: RoutingContextRequestSchema,
    output: RoutingContextResponseSchema,
    serviceOnly: true,
  },

  /**
   * GET /api/internal/users/recent
   * Bot-client startup hydration: Discord IDs of users active in the last N days.
   * Used to pre-populate the Discord.js DM channel cache (Layer 1 of the
   * post-deploy DM-silence fix).
   */
  recentUsers: {
    audience: 'internal',
    method: 'get',
    path: '/users/recent',
    id: 'recentUsers',
    // Capped at 365 days against crafted lookbacks; the DM prewarmer sends 30.
    query: { sinceDays: z.coerce.number().int().positive().max(365).optional() },
    output: RecentUsersResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
  },

  /**
   * GET /api/internal/secret-rotations
   * The per-environment secret-rotation ledger with overdue computed
   * server-side. Feeds bot-client's owner-channel rotation nag.
   */
  secretRotationStatus: {
    audience: 'internal',
    method: 'get',
    path: '/secret-rotations',
    id: 'secretRotationStatus',
    output: SecretRotationStatusResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
  },

  /**
   * GET /api/internal/models
   * The OpenRouter model catalog (cached in OpenRouterModelCache), powering the
   * bot-client `/models` command. Public re: user auth, but service-auth only
   * like every bot-client → gateway call. The single inputModality/outputModality
   * query pair covers the former /models/{text,vision,image-generation} sub-paths.
   */
  getModels: {
    audience: 'internal',
    method: 'get',
    path: '/models',
    id: 'getModels',
    query: {
      inputModality: z.enum(MODEL_MODALITIES).optional(),
      outputModality: z.enum(MODEL_MODALITIES).optional(),
      search: z.string().optional(),
      limit: z.coerce.number().int().positive().optional(),
    },
    output: ModelsListResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
    // Bulk (~340 models) + a cold cache can trigger an external OpenRouter
    // fetch — larger budget than a single-row RPC, same as getDenylistCache.
    timeoutMs: TIMEOUTS.GATEWAY_BULK_FETCH,
  },

  /**
   * GET /api/internal/denylist/cache
   * Bot-client startup hydration: full denylist for the in-memory cache.
   *
   * Currently mounted at /admin/denylist/cache but is a pure service-to-service
   * bulk-fetch with no human-actor semantics; the manifest reclassifies it
   * under /api/internal/.
   */
  getDenylistCache: {
    audience: 'internal',
    method: 'get',
    path: '/denylist/cache',
    id: 'getDenylistCache',
    output: DenylistCacheResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
    // Startup bulk hydration of the full denylist — larger budget than a
    // single-row RPC.
    timeoutMs: TIMEOUTS.GATEWAY_BULK_FETCH,
  },

  /**
   * PATCH /api/internal/diagnostic/:requestId/response-ids
   * Bot-client records the Discord message IDs of an AI response after
   * delivery, so future /inspect lookups by response-message-ID resolve.
   *
   * Currently mounted at /admin/diagnostic/:requestId/response-ids — the
   * route already uses requireServiceAuth (bot-client posts this internally
   * after AI response delivery, no human user is involved). The manifest
   * reclassifies it under /api/internal/* to make the audience contract
   * explicit at the URL level instead of implicit per-route middleware.
   */
  updateDiagnosticResponseIds: {
    audience: 'internal',
    method: 'patch',
    path: '/diagnostic/:requestId/response-ids',
    id: 'updateDiagnosticResponseIds',
    params: { requestId: z.string() },
    input: DiagnosticUpdateSchema,
    output: DiagnosticUpdateResponseSchema,
    serviceOnly: true,
  },

  /**
   * GET /api/internal/channel/:channelId
   * Bot-client looks up channel activation + override state. Called as a
   * service-to-service request without a human actor (no userId header sent
   * today, no user context needed) — the manifest moves it under internal/.
   */
  getChannelSettings: {
    audience: 'internal',
    method: 'get',
    path: '/channel/:channelId',
    id: 'getChannelSettings',
    params: { channelId: z.string() },
    output: GetChannelSettingsResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
    timeoutMs: TIMEOUTS.GATEWAY_RPC,
  },

  /**
   * GET /api/internal/admin-settings
   * Service-to-service read of the AdminSettings singleton (e.g. bot-client
   * checking whether auto-transcription is enabled at runtime). The owner-
   * facing read/write of the same data lives at /api/admin/settings
   * (audience 'admin', owner-guarded). This internal alias exists because the
   * owner route's requireUserAuth mount hard-rejects service calls (no
   * X-User-Id) before the handler's service-or-owner check can run, so a
   * service caller has no way to read it via the admin route. Reuses the same
   * handleGetAdminSettings handler (service-safe via its isAuthorizedForRead
   * check) — wired through EXPORT_NAME_OVERRIDES in handler-paths.ts.
   */
  getAdminSettingsInternal: {
    audience: 'internal',
    method: 'get',
    path: '/admin-settings',
    id: 'getAdminSettingsInternal',
    output: AdminSettingsSchema,
    serviceOnly: true,
    meta: { safeRead: true },
    timeoutMs: TIMEOUTS.GATEWAY_RPC,
  },

  /**
   * POST /api/internal/telemetry/command-event
   * One row per slash-command / context-menu invocation, emitted
   * fire-and-forget by bot-client's dispatch choke points. Records THAT a
   * command ran — name, outcome, latency, coarse location — and never what
   * was said. The handler drops every `context` key outside its allowlist
   * before insert, so the recorded surface cannot widen from the caller side.
   *
   * No `timeoutMs`: it lands on the WRITE default, and the caller never
   * awaits the promise anyway.
   */
  recordCommandEvent: {
    audience: 'internal',
    method: 'post',
    path: '/telemetry/command-event',
    id: 'recordCommandEvent',
    input: RecordCommandEventRequestSchema,
    output: RecordCommandEventResponseSchema,
    serviceOnly: true,
  },

  /**
   * POST /api/internal/export-smoke/start
   * Weekly export-path smoke: starts a full account-export job against the
   * system-reserved Orphaned-Characters sentinel account, self-healing the
   * sentinel row if it doesn't yet exist. Returns the created exportJobId
   * plus a source-DB row-count snapshot the smoke asserts the finished
   * artifact's manifest against. Deliberately bypasses the user route's
   * 24h export cooldown — this runs on its own weekly cadence against a
   * non-user-facing account, not a real user's export quota.
   */
  startExportSmoke: {
    audience: 'internal',
    method: 'post',
    path: '/export-smoke/start',
    id: 'startExportSmoke',
    input: ExportSmokeStartRequestSchema,
    output: ExportSmokeStartResponseSchema,
    serviceOnly: true,
    // No explicit timeoutMs — a full-account export assembly is a real
    // write (job-row upsert + BullMQ enqueue), so it inherits the WRITE
    // default rather than the tight GATEWAY_RPC budget a read gets.
  },

  /**
   * GET /api/internal/export-smoke/status
   * Polls the export-path smoke's export_jobs row by id.
   */
  getExportSmokeStatus: {
    audience: 'internal',
    method: 'get',
    path: '/export-smoke/status',
    id: 'getExportSmokeStatus',
    query: ExportSmokeStatusRequestSchema,
    output: ExportSmokeStatusResponseSchema,
    serviceOnly: true,
    meta: { safeRead: true },
    timeoutMs: TIMEOUTS.GATEWAY_RPC,
  },

  /**
   * POST /api/internal/preset-change-notices/ack
   * Deletes the preset-change notice rows named by id, once they have been
   * shown.
   */
  ackPresetChangeNotices: {
    audience: 'internal',
    method: 'post',
    path: '/preset-change-notices/ack',
    id: 'ackPresetChangeNotices',
    input: PresetChangeNoticeAckRequestSchema,
    output: PresetChangeNoticeAckResponseSchema,
    serviceOnly: true,
    timeoutMs: GATEWAY_TIMEOUTS.WRITE,
  },
} as const satisfies Record<string, RouteDef>;

export const internalRoutes = {
  ...baseInternalRoutes,
  ...internalRetentionRoutes,
  ...internalModeEndedRoutes,
  ...internalMessageEditsRoutes,
} as const satisfies Record<string, RouteDef>;
