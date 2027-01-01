/* eslint-disable sonarjs/no-duplicate-string -- Data tables: each store row repeats its keeps/when literals so every row reads on its own */
/**
 * The turn-mode tables, shared by the tests that hold them to the code.
 *
 * - `STORED` and `CACHED` say, per store, whether it keeps conversation
 *   content and whether that depends on the turn's mode. `turnModeStores.test.ts`
 *   checks their keys and pins; `turnStoreList.test.ts` checks that the
 *   documented store list names exactly the content stores here.
 * - `CONTEXT_READS` says which context reads need the past. Only
 *   `turnModeStores.test.ts` uses it.
 */

import type { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import type { Prisma } from '@tzurot/common-types/services/prisma';
import { type ContextDataSource } from '../services/context/types.js';

/** Who a store's writes answer to, with the evidence that holds it there. */
type StoreRule =
  /** No content or ids from a conversation turn. */
  | { keeps: 'nothing' }
  /** Message, job or row ids, counters or timings only. */
  | { keeps: 'ids' }
  /** Holds text or something derived from it, whatever the mode. */
  | { keeps: 'content'; when: 'every-mode'; why: string }
  /** Written only when the turn may leave a trace. */
  | {
      keeps: 'content';
      when: 'needs-trace';
      pinnedBy: { file: string; test: string };
    };

const PIN_MEMORY = {
  file: 'services/ai-worker/src/services/turnModeChain.seam.test.ts',
  test: 'writes no memory for a reroll whose job mode leaves no trace',
};
const PIN_PENDING_MEMORY = {
  file: 'services/ai-worker/src/services/ConversationalRAGService.test.ts',
  test: 'builds no skipped-author memory when the survivor leaves no trace, whatever the skipped authors are',
};
// A fact is extracted only from saved memory rows, so what holds it back is that no memory is saved.
const PIN_MEMORY_FACT = {
  file: 'services/ai-worker/src/services/turnModeChain.seam.test.ts',
  test: 'reads no memory or facts, and writes none, under a merged no-past, no-trace job with a permissive skipped person',
};
const PIN_PERSONA_DIGEST = {
  file: 'services/ai-worker/src/services/recentDaysDigest/recentDaysDigestGeneration.component.test.ts',
  test: 'applies the stored turnMode to the window',
};

/**
 * Every Prisma model. `Persona` and `UserFeedback` hold user-typed text that is
 * not a conversation turn, so they are `nothing`.
 */
export const STORED: Record<Prisma.ModelName, StoreRule> = {
  // Conversation content, written only when the turn may leave a trace.
  Memory: { keeps: 'content', when: 'needs-trace', pinnedBy: PIN_MEMORY },
  PendingMemory: { keeps: 'content', when: 'needs-trace', pinnedBy: PIN_PENDING_MEMORY },
  MemoryFact: { keeps: 'content', when: 'needs-trace', pinnedBy: PIN_MEMORY_FACT },
  PersonaPersonalityDigest: {
    keeps: 'content',
    when: 'needs-trace',
    pinnedBy: PIN_PERSONA_DIGEST,
  },
  // Conversation content, kept whatever the mode.
  ConversationHistory: {
    keeps: 'content',
    when: 'every-mode',
    why: "The reply needs its channel's recent messages; the digest and other-channel queries exclude no-trace rows by their recorded mode.",
  },
  JobResult: {
    keeps: 'content',
    when: 'every-mode',
    why: 'Holds the reply for delivery, whatever the mode; the hourly cleanup removes it afterwards.',
  },
  LlmDiagnosticLog: {
    keeps: 'content',
    when: 'every-mode',
    why: 'A 7-day debugging copy of the request and response, kept so a failure can be diagnosed.',
  },
  ExportJob: {
    keeps: 'content',
    when: 'every-mode',
    why: "The user's own export of their data, produced on request.",
  },
  DiscordAssetDescription: {
    keeps: 'content',
    when: 'every-mode',
    why: 'A durable description of a sticker attachment, shared across turns and kept whatever the mode — the tier-3 twin of the CACHED VISION_CANONICAL entry.',
  },
  // Ids, counters and timings.
  SyncTombstone: { keeps: 'ids' },
  UsageLog: { keeps: 'ids' },
  CommandEvent: { keeps: 'ids' },
  ReleaseDeliveryLog: { keeps: 'ids' },
  RetentionPurgeLog: { keeps: 'ids' },
  ImportJob: { keeps: 'ids' },
  ErasedEntitySuppression: { keeps: 'nothing' },
  // Configuration, credentials, settings, and user-typed text that is not a turn.
  User: { keeps: 'nothing' },
  AdminSettings: { keeps: 'nothing' },
  UserApiKey: { keeps: 'nothing' },
  Persona: { keeps: 'nothing' },
  SystemPrompt: { keeps: 'nothing' },
  LlmConfig: { keeps: 'nothing' },
  PresetChangeNotice: { keeps: 'nothing' },
  PersonalityDefaultConfig: { keeps: 'nothing' },
  PersonalityVisionDefaultConfig: { keeps: 'nothing' },
  TtsConfig: { keeps: 'nothing' },
  PersonalityDefaultTtsConfig: { keeps: 'nothing' },
  Personality: { keeps: 'nothing' },
  PersonalityOwner: { keeps: 'nothing' },
  PersonalityAlias: { keeps: 'nothing' },
  UserPersonalityConfig: { keeps: 'nothing' },
  UserPersonaHistoryConfig: { keeps: 'nothing' },
  ChannelSettings: { keeps: 'nothing' },
  ShapesPersonaMapping: { keeps: 'nothing' },
  DenylistedEntity: { keeps: 'nothing' },
  UserCredential: { keeps: 'nothing' },
  ReleaseAnnouncement: { keeps: 'nothing' },
  UserFeedback: { keeps: 'nothing' },
  SecretRotation: { keeps: 'nothing' },
  UserGuildInfo: { keeps: 'nothing' },
};

/** Every Redis key prefix in `REDIS_KEY_PREFIXES`. */
export const CACHED: Record<keyof typeof REDIS_KEY_PREFIXES, StoreRule> = {
  // Reply, transcript, description or audio content, kept whatever the mode.
  JOB_RESULT: {
    keeps: 'content',
    when: 'every-mode',
    why: 'Holds a voice transcript or an image description for the job that waits on it, whatever the mode.',
  },
  VOICE_TRANSCRIPT: {
    keeps: 'content',
    when: 'every-mode',
    why: 'Transcript of a voice message the turn was built from.',
  },
  VISION_CANONICAL: {
    keeps: 'content',
    when: 'every-mode',
    why: 'A description of an attachment, shared across turns, so kept whatever the mode.',
  },
  TTS_AUDIO: {
    keeps: 'content',
    when: 'every-mode',
    why: 'Synthesized reply audio until delivery, whatever the mode.',
  },
  MULTI_TAG_ENTRY: {
    keeps: 'content',
    when: 'every-mode',
    why: "Coordinator state for a multi-character reply: holds the user's message text until every slot delivers.",
  },
  SINGLE_JOB_CONTEXT: {
    keeps: 'content',
    when: 'every-mode',
    why: "Delivery context of a reply in flight: holds the user's message text until the reply is sent.",
  },
  // Ids, counters and timings.
  WEBHOOK_MESSAGE: { keeps: 'ids' },
  VISION_INFLIGHT: { keeps: 'ids' },
  VISION_FAILURE: { keeps: 'ids' },
  REQUEST_DEDUP: { keeps: 'ids' },
  RATE_LIMIT: { keeps: 'ids' },
  INCOGNITO: { keeps: 'ids' },
  FRESH: { keeps: 'ids' },
  MODE_ENDED: { keeps: 'ids' },
  SESSION_MSG_INDEX: { keeps: 'ids' },
  PROCESSED_MESSAGE: { keeps: 'ids' },
  MULTI_TAG_JOB_INDEX: { keeps: 'ids' },
  MULTI_TAG_SOURCE_INDEX: { keeps: 'ids' },
  MULTI_TAG_STALE_JOBS: { keeps: 'ids' },
  MULTI_TAG_SLOT_DELIVERED: { keeps: 'ids' },
  MULTI_TAG_SYNTHETIC_TIMEOUT: { keeps: 'ids' },
  FEEDBACK_DAILY: { keeps: 'ids' },
  SCHEDULED_JOB_HEALTH: { keeps: 'ids' },
  // Settings, credentials, cooldowns and sentinels.
  OPENROUTER_MODELS: { keeps: 'nothing' },
  SESSION: { keeps: 'nothing' },
  MULTI_TAG_DM_BACKFILL_TRIED: { keeps: 'nothing' },
  MEMORY_PREVIEW_TOKEN: { keeps: 'nothing' },
  MEMORY_PURGE_TOKEN: { keeps: 'nothing' },
  ACCOUNT_DELETE_TOKEN: { keeps: 'nothing' },
  FEEDBACK_COOLDOWN: { keeps: 'nothing' },
  CATALOG_DRIFT_SENTINEL: { keeps: 'nothing' },
  OWNER_ALERT_SENTINEL: { keeps: 'nothing' },
};

/** Every `ContextDataSource` read a turn makes while building its context. */
export const CONTEXT_READS: Record<keyof ContextDataSource, 'every-mode' | 'needs-past'> = {
  getChannelHistoryWindow: 'every-mode',
  getCrossChannelHistory: 'needs-past',
  getMessageByDiscordId: 'every-mode',
  findUserByDiscordId: 'every-mode',
  findUserIdsByDiscordIds: 'every-mode',
  getPersonaIdsOwnedByDiscordIds: 'every-mode',
  getDeniedMessageIdsForLiveCopies: 'every-mode',
  getStoredTurnMessageIds: 'every-mode',
  getUserTimezone: 'every-mode',
  getContextEpoch: 'every-mode',
  getPersonalityNamesByIds: 'every-mode',
  getRosterBlurbsByIds: 'every-mode',
  // Shortens replies already in this channel's window, so it is not a read of the past.
  getUsableAssistantSummariesByTriggerIds: 'every-mode',
  getUserIdentitiesByDiscordIds: 'every-mode',
  getRecentDaysDigest: 'needs-past',
};
