/**
 * Queue Constants
 *
 * Job queue configuration, status, types, and prefixes.
 */

/**
 * Queue configuration
 *
 * IMPORTANT: Jobs contain full conversation history (can be 50-100KB each).
 * Keep limits low to prevent Redis bloat, especially on Railway's shared instances.
 */
export const QUEUE_CONFIG = {
  /** Maximum number of completed jobs to keep in history (reduced from 100 to prevent Redis bloat) */
  COMPLETED_HISTORY_LIMIT: 10,
  /** Maximum age (seconds) to retain completed reply jobs in Redis (24h; well above 30m/40m/2h recovery TTLs) */
  COMPLETED_HISTORY_AGE_SECONDS: 24 * 3600,
  /** Maximum number of failed jobs to keep in history (reduced from 500 to prevent Redis bloat) */
  FAILED_HISTORY_LIMIT: 50,
  /** Maximum age (seconds) to retain failed reply jobs in Redis (24h; well above 30m/40m/2h recovery TTLs) */
  FAILED_HISTORY_AGE_SECONDS: 24 * 3600,
  /** Maximum number of completed scheduled jobs to keep */
  SCHEDULED_COMPLETED_LIMIT: 10,
  /** Maximum number of failed scheduled jobs to keep */
  SCHEDULED_FAILED_LIMIT: 50,
} as const;

/**
 * Shared BullMQ completed-job retention for the AI reply queue, used by
 * api-gateway (`aiQueue`) and ai-worker (`createMainWorker`). BullMQ evaluates
 * `age` lazily when a later job completes; ai-worker's hourly
 * `cleanup-job-results` sweep enforces it on quiet instances.
 */
export const AI_REPLY_COMPLETED_RETENTION = {
  count: QUEUE_CONFIG.COMPLETED_HISTORY_LIMIT,
  age: QUEUE_CONFIG.COMPLETED_HISTORY_AGE_SECONDS,
} as const;

/**
 * Shared BullMQ failed-job retention for the AI reply queue, used by
 * api-gateway (`aiQueue`) and ai-worker (`createMainWorker`, which also
 * covers flow-produced reply jobs). BullMQ evaluates `age` lazily when a
 * later job fails; ai-worker's hourly `cleanup-job-results` sweep enforces it
 * on quiet instances.
 */
export const AI_REPLY_FAILED_RETENTION = {
  count: QUEUE_CONFIG.FAILED_HISTORY_LIMIT,
  age: QUEUE_CONFIG.FAILED_HISTORY_AGE_SECONDS,
} as const;

/**
 * Retention bounds for the `job-results` Redis Stream, written by ai-worker
 * (`RedisService.publishJobResult`) and swept hourly on quiet instances
 * (`cleanupRedisJobResults`).
 */
export const JOB_RESULTS_STREAM = {
  NAME: 'job-results',
  MAX_LEN: 10_000,
  /** Maximum age (ms) to retain entries in the job-results Redis Stream (24h; well above the 2h recovery ceiling). */
  MAX_AGE_MS: 24 * 60 * 60 * 1000,
} as const;

/**
 * Name of ai-worker's scheduled-job cron queue (pending-memory processing,
 * cleanup jobs). Consumers: `ai-worker/index.ts` (queue + worker),
 * `tooling/deployment/maintenance.ts` (paused during destructive-migration
 * windows — its cron ticks hit Prisma and must not fire mid-migration).
 */
export const SCHEDULED_QUEUE_NAME = 'scheduled-jobs';

/**
 * Queue for async fact-extraction jobs (memory Phase 2). Produced by
 * `ai-worker` (live batching) and `api-gateway` (user-edit re-extraction),
 * consumed by `ai-worker`. Separate from the main AI queue so background
 * extraction never competes with user-facing generation concurrency, and the
 * kill switch can stop the worker cleanly.
 */
export const FACT_EXTRACTION_QUEUE_NAME = 'fact-extraction';

/**
 * Shared BullMQ retention bounds for `FACT_EXTRACTION_QUEUE_NAME`, used by
 * ai-worker (`ExtractionTrigger`), api-gateway (`factExtractionQueue` and
 * user-edit re-extraction), and tooling (`memory:backfill-facts`).
 */
export const FACT_EXTRACTION_RETENTION = {
  /** Retain up to 50 completed jobs or 24 hours of completed history. */
  COMPLETED: { count: 50, age: 24 * 3600 },
  /** Retain up to 100 failed jobs or 7 days of failed history. */
  FAILED: { count: 100, age: 7 * 24 * 3600 },
} as const;

/**
 * Queue for async memory-archive summarization jobs. Worker-internal to
 * ai-worker (it both enqueues and consumes); separate from the fact-extraction
 * queue so a summary backlog never starves fact extraction.
 */
export const ARCHIVE_SUMMARY_QUEUE_NAME = 'archive-summary';

/**
 * Queue for release-notes / broadcast DM delivery jobs. Produced by
 * api-gateway (recipient resolution + announcement bookkeeping live there);
 * consumed by bot-client (the only service holding the Discord client).
 * Separate from the main AI queue so a blast never competes with
 * user-facing generation and can be paused/drained independently.
 */
export const RELEASE_BROADCAST_QUEUE_NAME = 'release-broadcast';

/**
 * Queue for retention warning-DM delivery jobs (Phase 3's reachable branch).
 * Produced by api-gateway (cohort resolution + grace bookkeeping live there);
 * consumed by bot-client (the only service holding the Discord client).
 * Deliberately NOT a job type on the release-broadcast queue: that queue's
 * at-least-once delivery bound depends on it staying single-purpose,
 * concurrency-1, FIFO (see docs/reference/features/release-notifications.md).
 */
export const RETENTION_NOTIFY_QUEUE_NAME = 'retention-notify';

/**
 * Queue for catalog-drift owner alerts. Produced by api-gateway's
 * CatalogDriftChecker (one batched job per catalog-refresh cycle that newly
 * detects drift); consumed by bot-client's owner-alert worker. Separate from
 * the other gateway-fed queues so alerting never competes with DM delivery.
 */
export const CATALOG_DRIFT_ALERT_QUEUE_NAME = 'catalog-drift-alert';

/**
 * Queue for generic owner-channel alerts. Produced by ai-worker (e.g. the
 * pending-memories sweep), consumed by bot-client's owner-alert worker. A
 * generic alert (title, description, fields), distinct from the "ops-alert"
 * ErrorChannelReporter embeds.
 */
export const OWNER_ALERT_QUEUE_NAME = 'owner-alert';

/**
 * Queue for deleting owner-channel feedback posts when the backing
 * user_feedback rows are deleted (90-day retention sweep or account deletion).
 * Produced by api-gateway, consumed by bot-client.
 */
export const OWNER_CHANNEL_DELETE_QUEUE_NAME = 'owner-channel-delete';

/**
 * Job ID prefixes for different job types
 */
export const JOB_PREFIXES = {
  /** Prefix for LLM generation jobs */
  LLM_GENERATION: 'llm-',
  /** Prefix for audio transcription jobs */
  AUDIO_TRANSCRIPTION: 'audio-',
  /** Prefix for image description jobs */
  IMAGE_DESCRIPTION: 'image-',
  /** Prefix for full-account export jobs */
  ACCOUNT_EXPORT: 'account-export-',
  /** Prefix for TTS audio-regeneration jobs (the voice reattach after Edit Response or reroll) */
  TTS_REGENERATE: 'tts-regenerate-',
  /** Prefix for voice-cleanup jobs (delete stored voice copies of replaced or removed slugs) */
  VOICE_CLEANUP: 'voice-cleanup-',
  /** Prefix for owner-channel message deletion jobs (delete posted feedback copies) */
  OWNER_CHANNEL_DELETE: 'owner-channel-delete-',
} as const;

/**
 * Request ID suffixes for preprocessing jobs
 */
export const JOB_REQUEST_SUFFIXES = {
  /** Suffix for audio transcription request IDs */
  AUDIO: '-audio',
  /** Suffix for image description request IDs */
  IMAGE: '-image',
} as const;

/**
 * Redis key prefixes for job data and bot state
 */
export const REDIS_KEY_PREFIXES = {
  /** Prefix for job result storage in Redis */
  JOB_RESULT: 'job-result:',
  /** Prefix for webhook message -> personality mapping */
  WEBHOOK_MESSAGE: 'webhook:',
  /** Prefix for voice transcript cache */
  VOICE_TRANSCRIPT: 'transcript:',
  /**
   * Prefix for the model-AGNOSTIC "best available" vision description (two-tier
   * cache). Every consumer reads this, so a free-tier user gets a description a
   * paid model already produced. Writes are tier-promoted (a weaker model can't
   * clobber a stronger model's description). Deliberately distinct from the
   * retired legacy per-model `vision:` prefix, whose entries just aged out.
   */
  VISION_CANONICAL: 'vision:canon:',
  /** Single-flight marker: a describe for this image is in flight — concurrent
   *  callers (multi-character fan-out) coalesce onto the winner's result. */
  VISION_INFLIGHT: 'vision:inflight:',
  /** Key for OpenRouter models cache */
  OPENROUTER_MODELS: 'openrouter:models',
  /** Prefix for request deduplication cache */
  REQUEST_DEDUP: 'dedup:',
  /** Prefix for rate limiting counters */
  RATE_LIMIT: 'ratelimit:',
  /** Prefix for incognito mode sessions (memory writing disabled) */
  INCOGNITO: 'incognito:',
  /** Prefix for fresh mode sessions (memory retrieval disabled; memories kept) */
  FRESH: 'fresh:',
  /**
   * Prefix for timed privacy-mode ended markers.
   * Key: `mode-ended:{discordUserId}:{personalityId|all}:{fresh|incognito}`.
   * Value: JSON `{ endsAt: <ISO> }`, TTL = session duration + 24h.
   * Cleared on manual mode change/disable, post-delivery ack, and account erase.
   */
  MODE_ENDED: 'mode-ended:',
  /** Prefix for dashboard sessions (e.g., character editing) */
  SESSION: 'session:',
  /** Prefix for dashboard session message ID index (messageId -> sessionKey lookup) */
  SESSION_MSG_INDEX: 'session-msg:',
  /** Prefix for processed message idempotency check (prevents duplicate job processing) */
  PROCESSED_MESSAGE: 'processed:',
  /** Prefix for vision failure negative cache (prevents re-hammering failed images) */
  VISION_FAILURE: 'vision:fail:',
  /**
   * Prefix for TTS audio buffer storage (binary, keyed by jobId).
   * TTL: MULTI_TAG.REDIS_TTL_SEC — audio must outlive every deferred
   * delivery path (ordered-delivery holds up to the multi-tag safety
   * window; late-result recovery up to this same TTL), or replies deliver
   * voiceless.
   */
  TTS_AUDIO: 'tts-audio:',
  /** Prefix for multi-tag coordinator entries (keyed by groupId) */
  MULTI_TAG_ENTRY: 'multitag:entry:',
  /** Prefix for multi-tag jobId → groupId reverse index */
  MULTI_TAG_JOB_INDEX: 'multitag:job-index:',
  /** Prefix for multi-tag sourceMessageId → groupId index (dedupe/source lookup) */
  MULTI_TAG_SOURCE_INDEX: 'multitag:source-index:',
  /** SET of jobIds whose pre-restart results must be discarded on arrival */
  MULTI_TAG_STALE_JOBS: 'multitag:stale-jobids',
  /** Prefix for the DM "we already attempted history-scan backfill" sentinel */
  MULTI_TAG_DM_BACKFILL_TRIED: 'multitag:dm-backfill-tried:',
  /** Prefix for per-slot "already delivered" dedup marker. When present, recovery drops the slot's
   * re-dispatch; if a sibling can still produce output the slot is rehydrated in a terminal state
   * (out of the safety timer's pending set, skipped at flush), and if every slot is marked the
   * entry is discarded instead of rehydrated. */
  MULTI_TAG_SLOT_DELIVERED: 'multitag:slot-delivered:',
  /**
   * Prefix for the synthetic-timeout recovery marker, keyed by jobId. Written
   * when the coordinator gives up on a slot, or OrphanedJobNotifier on a single
   * message or slash job, and delivers a synthetic timeout; value is JSON
   * delivery context so a late-arriving real result can be sent
   * as a follow-up instead of dropped. TTL: MULTI_TAG.REDIS_TTL_SEC.
   */
  MULTI_TAG_SYNTHETIC_TIMEOUT: 'multitag:synthetic-timeout:',
  /**
   * Prefix for the single-personality job delivery context, keyed by jobId.
   * Value is JSON identifiers (channel, source message, personality, persona)
   * sufficient to rebuild a `PendingJobContext` after a restart — the live
   * Discord objects and the typing-indicator timer are re-created at recovery.
   * Multi-tag slots are deliberately NOT written here; `MULTI_TAG_ENTRY` owns
   * their recovery state and a second entry would let both recovery paths
   * adopt the same job.
   */
  SINGLE_JOB_CONTEXT: 'singlejob:context:',
  /**
   * Prefix for batch-delete preview tokens. Key: `memory:preview:{userId}:{token}`.
   * Value: JSON-encoded filter that produced the preview. TTL: 5 min.
   * Consumer: `api-gateway/ActionTokenService`.
   */
  MEMORY_PREVIEW_TOKEN: 'memory:preview:',
  /**
   * Prefix for memory purge confirmation tokens. Key:
   * `memory:purge:{userId}:{token}`. Value: JSON-encoded `{ personalityId }`
   * binding. TTL: 5 min.
   * Consumer: `api-gateway/ActionTokenService`.
   */
  MEMORY_PURGE_TOKEN: 'memory:purge:',
  /**
   * Prefix for account-deletion confirmation tokens. Key:
   * `account:delete:{discordUserId}:{token}`. Value: JSON-encoded
   * `{ issuedAt }` (the deletion target is the key's own user — no extra
   * binding needed). TTL: 5 min.
   * Consumer: `api-gateway/ActionTokenService`.
   */
  ACCOUNT_DELETE_TOKEN: 'account:delete:',
  /**
   * Feedback-intake cooldown gate. Key: `feedback:cooldown:{discordUserId}`.
   * Value: '1'. TTL: FEEDBACK_LIMITS.COOLDOWN_SECONDS.
   * Consumer: `api-gateway/routes/user/feedback`.
   */
  FEEDBACK_COOLDOWN: 'feedback:cooldown:',
  /**
   * Feedback-intake daily counter. Key:
   * `feedback:daily:{discordUserId}:{YYYY-MM-DD}`. Value: submission count
   * (plain INCR + EXPIRE, fail-open). TTL: ~25h.
   * Consumer: `api-gateway/routes/user/feedback`.
   */
  FEEDBACK_DAILY: 'feedback:daily:',
  /**
   * Per-(configId, modelId) "already alerted this delisting" sentinel.
   * Key: `catalog:drift-alerted:{configId}:{modelId}`. Value: '1'. No TTL —
   * the alert fires once per delisting, and only a later cycle where the id
   * resolves again (recovery, or a re-add to the catalog) deletes the key, so
   * a future delisting of the same pair alerts again. Consumer:
   * api-gateway's CatalogDriftChecker.
   */
  CATALOG_DRIFT_SENTINEL: 'catalog:drift-alerted:',
  /**
   * Per-alertKey "already alerted in this window" sentinel for generic owner
   * alerts. Key: `owner-alert:sent:{alertKey}`. Value: '1'. Set with NX and a
   * TTL (the dedup window), so a persistent condition re-alerts once per
   * window. Consumers: ai-worker's owner-alert publisher, and bot-client's
   * job alerts (which set it only after a delivered post).
   */
  OWNER_ALERT_SENTINEL: 'owner-alert:sent:',
  /**
   * Per-job health hash. Key: `scheduled-job:health:{jobName}`. Fields:
   * `lastSuccessAt`, `firstSeenAt` (epoch ms), `failStreak`. No TTL — an
   * expired record would read as a job never seen. Consumers: ai-worker's
   * scheduled worker, bot-client's overdue check and retention tick.
   */
  SCHEDULED_JOB_HEALTH: 'scheduled-job:health:',
} as const;

/** Dedup window for owner alerts: one alert per alertKey per this many seconds */
export const OWNER_ALERT_DEDUP_SECONDS = 86400;

/**
 * Redis pub/sub channels
 */
export const REDIS_CHANNELS = {
  /** Channel for broadcasting personality cache invalidation events across services */
  CACHE_INVALIDATION: 'cache:invalidation',
  /** Channel for broadcasting API key cache invalidation events across services */
  API_KEY_CACHE_INVALIDATION: 'cache:api-key-invalidation',
  /** Channel for broadcasting LLM config cache invalidation events across services */
  LLM_CONFIG_CACHE_INVALIDATION: 'cache:llm-config-invalidation',
  /** Channel for broadcasting TTS config cache invalidation events across services */
  TTS_CONFIG_CACHE_INVALIDATION: 'cache:tts-config-invalidation',
  /** Channel for broadcasting persona cache invalidation events across services */
  PERSONA_CACHE_INVALIDATION: 'cache:persona-invalidation',
  /** Channel for broadcasting channel activation cache invalidation events across bot-client instances */
  CHANNEL_ACTIVATION_CACHE_INVALIDATION: 'cache:channel-activation-invalidation',
  /** Channel for broadcasting config cascade cache invalidation events across services */
  CONFIG_CASCADE_CACHE_INVALIDATION: 'cache:config-cascade-invalidation',
  /** Channel for broadcasting denylist cache invalidation events across bot-client instances */
  DENYLIST_CACHE_INVALIDATION: 'cache:denylist-invalidation',
  /** Channel for broadcasting STT resolver cache invalidation events across services */
  STT_RESOLVER_CACHE_INVALIDATION: 'cache:stt-resolver-invalidation',
  /** Channel for broadcasting system-settings (admin_settings.system_settings) invalidation events across services */
  SYSTEM_SETTINGS_CACHE_INVALIDATION: 'cache:system-settings-invalidation',
  /** Channel for broadcasting user provisioning-cache invalidation events
   *  across services — the delete route publishes on account erasure so every
   *  process's UserService drops the now-dead discordId→userId mapping. */
  USER_CACHE_INVALIDATION: 'cache:user-invalidation',
} as const;

/**
 * Job status types for queue processing
 */
export enum JobStatus {
  Queued = 'queued',
  Processing = 'processing',
  Completed = 'completed',
  Failed = 'failed',
}

/**
 * Job types for queue processing
 *
 * Job chain architecture:
 * - Preprocessing jobs (AudioTranscription, ImageDescription) run first
 * - LLMGeneration job depends on preprocessing results
 * - Each job has independent timeout and retry budget
 */
export enum JobType {
  /** Audio transcription preprocessing job */
  AudioTranscription = 'audio-transcription',
  /** Image description preprocessing job */
  ImageDescription = 'image-description',
  /** LLM generation job (may depend on preprocessing jobs) */
  LLMGeneration = 'llm-generation',
  /** Full-account data export job (data-rights; fills an export_jobs row) */
  AccountExport = 'account-export',
  /** Async fact extraction from verbatim episodes (memory Phase 2) */
  FactExtraction = 'fact-extraction',
  /** Release-notes / broadcast DM delivery batch (consumed by bot-client) */
  ReleaseBroadcastDm = 'release-broadcast-dm',
  /** Retention warning-DM delivery batch (Phase 3; consumed by bot-client) */
  RetentionNotifyDm = 'retention-notify-dm',
  /** Catalog-drift owner alert batch — delisted configured models (consumed by bot-client) */
  CatalogDriftAlert = 'catalog-drift-alert',
  /** Generic owner-channel alert (produced by ai-worker, consumed by bot-client) */
  OwnerAlert = 'owner-alert',
  /** Asynchronous memory-archive summarization of one stored episode. */
  ArchiveSummary = 'archive-summary',
  /** TTS audio regeneration for an edited or rerolled reply (the voice reattach after Edit Response or reroll) */
  TtsRegenerate = 'tts-regenerate',
  /** Delete stored voice copies of replaced, removed or deleted character slugs (consumed by ai-worker) */
  VoiceCleanup = 'voice-cleanup',
  /** Delete owner-channel feedback messages whose backing user_feedback rows were removed (consumed by bot-client) */
  OwnerChannelDelete = 'owner-channel-delete',
}
