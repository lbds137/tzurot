import type { Client } from 'discord.js';
import { Queue, type Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { getConfig } from '@tzurot/common-types/config/config';
import { MaintenanceFlag } from '@tzurot/common-types/services/MaintenanceFlag';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  parseRedisUrl,
  createBullMQRedisConfig,
  createIORedisClient,
} from '@tzurot/common-types/utils/redis';
import {
  CacheInvalidationService,
  ChannelActivationCacheInvalidationService,
  DenylistCacheInvalidationService,
} from '@tzurot/cache-invalidation';
import { WebhookManager } from './utils/WebhookManager.js';
import { getServiceClient } from './utils/gatewayClients.js';
import type { ForwardedAuthorPersonalityResolver } from './utils/forwardedMessageUtils.js';
import type { MessageHandler } from './handlers/MessageHandler.js';
import { ResultsListener } from './services/ResultsListener.js';
import type { JobTracker } from './services/JobTracker.js';
import { JobFailureListener } from './services/JobFailureListener.js';
import {
  OrphanedJobNotifier,
  type OrphanedJobNotifierDeps,
} from './services/OrphanedJobNotifier.js';
import { setupReleaseDmWorker } from './services/releaseDm/setupReleaseDmWorker.js';
import { setupRetentionNotifyWorker } from './services/retentionNotice/setupRetentionNotifyWorker.js';
import { setupCatalogDriftAlertWorker } from './services/catalogAlert/setupCatalogDriftAlertWorker.js';
import { setupOwnerAlertWorker } from './services/ownerAlert/setupOwnerAlertWorker.js';
import { setupOwnerChannelDeleteWorker } from './services/ownerChannelDelete/setupOwnerChannelDeleteWorker.js';
import { startWorkersOnClientReady } from './services/dmWorkerReadyGate.js';
import { ResponseOrderingService } from './services/ResponseOrderingService.js';
import { DiscordResponseSender } from './services/DiscordResponseSender.js';
import { MessageContextBuilder } from './services/MessageContextBuilder.js';
import {
  ConversationPersistence,
  type ConversationPersistenceDeps,
} from './services/ConversationPersistence.js';
import { VoiceTranscriptionService } from './services/VoiceTranscriptionService.js';
import { ReplyResolutionService } from './services/ReplyResolutionService.js';
import { SlotDeliveryService } from './services/SlotDeliveryService.js';
import { type MultiTagCoordinator } from './services/MultiTagCoordinator.js';
import type { MultiTagPersistence } from './services/MultiTagPersistence.js';
import type { MultiTagRecovery } from './services/MultiTagRecovery.js';
import type { SingleJobRecovery } from './services/SingleJobRecovery.js';
import { HttpPersonalityLoader } from './services/HttpPersonalityLoader.js';
import { DenylistCache } from './services/DenylistCache.js';
import { DMCacheWarmer } from './services/DMCacheWarmer.js';
import { registerServices } from './services/serviceRegistry.js';
import { redis as botRedis } from './redis.js';

// Processors
import {
  buildPersonalityChatPipeline,
  buildMultiTagStack,
  buildJobTrackingStack,
  buildMessageHandler,
} from './composition.js';
import { validateRedisUrl } from './startup.js';

const logger = createLogger('bot-client');
const envConfig = getConfig();

/**
 * Services returned by the composition root
 */
export interface Services {
  messageHandler: MessageHandler;
  jobTracker: JobTracker;
  resultsListener: ResultsListener;
  jobFailureListener: JobFailureListener;
  responseOrderingService: ResponseOrderingService;
  voiceTranscription: VoiceTranscriptionService;
  webhookManager: WebhookManager;
  cacheRedis: Redis;
  cacheInvalidationService: CacheInvalidationService;
  channelActivationCacheInvalidationService: ChannelActivationCacheInvalidationService;
  denylistCache: DenylistCache;
  denylistCacheInvalidationService: DenylistCacheInvalidationService;
  dmCacheWarmer: DMCacheWarmer;
  /** Maintenance-window gate — checked at both Discord front doors. */
  maintenanceFlag: MaintenanceFlag;
  multiTagCoordinator: MultiTagCoordinator;
  multiTagPersistence: MultiTagPersistence;
  multiTagRecovery: MultiTagRecovery;
  /**
   * Boot-time re-adoption of single-personality jobs left in flight by the
   * previous process. The single-tag counterpart to `multiTagRecovery`; both
   * must run before the results listener attaches.
   */
  singleJobRecovery: SingleJobRecovery;
  /**
   * BullMQ Queue handle for polling authoritative job state: used by
   * MultiTagRecovery (jobs in flight at the previous process's shutdown)
   * and by MultiTagCoordinator's safety-timeout last-chance re-poll.
   * Owned by the composition root; closed in the shutdown sequence.
   */
  multiTagStateQueue: Queue;
  /**
   * Release-broadcast DM worker (one of bot-client's two BullMQ consumers) —
   * delivers gateway-produced broadcast batches as user DMs. Closed FIRST
   * in shutdown so no DM send straddles the process teardown.
   */
  releaseDmWorker: Worker;
  /** Retention-notice DM worker, closed in the same early shutdown step. */
  retentionNotifyWorker: Worker;
  /** Catalog-drift owner-alert worker, closed in the same early shutdown step. */
  catalogDriftAlertWorker: Worker;
  /** Generic owner-alert worker, closed in the same early shutdown step. */
  ownerAlertWorker: Worker;
  /** Owner-channel feedback delete worker, closed in the same early shutdown step. */
  ownerChannelDeleteWorker: Worker;
}

/**
 * Build the cache-invalidation Redis client. Validates env, wires the error
 * handler, logs initialization. Extracted from `createServices` so its
 * non-null-assertion suppression doesn't bloat the main wiring body.
 */
function buildCacheRedis(): Redis {
  validateRedisUrl();
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- REDIS_URL is validated by validateRedisUrl() above; TS can't narrow across the function boundary
  const cacheRedis = createIORedisClient(envConfig.REDIS_URL!, 'BotClientCacheRedis', logger);
  logger.info('Redis client initialized for cache invalidation');
  return cacheRedis;
}

/**
 * Composition Root
 *
 * This is where all dependencies are instantiated and wired together.
 * Full dependency injection - no service creates its own dependencies.
 */
/** Denylist cache + its pub/sub invalidation — built together, used together. */
function createDenylistServices(cacheRedis: Redis): {
  denylistCache: DenylistCache;
  denylistCacheInvalidationService: DenylistCacheInvalidationService;
} {
  return {
    denylistCache: new DenylistCache(),
    denylistCacheInvalidationService: new DenylistCacheInvalidationService(cacheRedis),
  };
}

/**
 * The gateway-fed workers (release broadcast + retention notice DM delivery,
 * plus the catalog-drift owner alert) — constructed eagerly, together, so
 * shutdown ownership is explicit, but NOT running: `createServices` runs
 * before `client.login`, and a job processed before the client is ready
 * fails every send. All start on Discord ClientReady via
 * `startWorkersOnClientReady`.
 */
function createDmWorkers(client: Client): {
  releaseDmWorker: Worker;
  retentionNotifyWorker: Worker;
  catalogDriftAlertWorker: Worker;
  ownerAlertWorker: Worker;
  ownerChannelDeleteWorker: Worker;
} {
  const releaseDmWorker = setupReleaseDmWorker({ client });
  const retentionNotifyWorker = setupRetentionNotifyWorker({ client });
  const catalogDriftAlertWorker = setupCatalogDriftAlertWorker({ client });
  const ownerAlertWorker = setupOwnerAlertWorker({ client });
  const ownerChannelDeleteWorker = setupOwnerChannelDeleteWorker({ client });
  startWorkersOnClientReady(client, [
    releaseDmWorker,
    retentionNotifyWorker,
    catalogDriftAlertWorker,
    ownerAlertWorker,
    ownerChannelDeleteWorker,
  ]);
  return {
    releaseDmWorker,
    retentionNotifyWorker,
    catalogDriftAlertWorker,
    ownerAlertWorker,
    ownerChannelDeleteWorker,
  };
}

/**
 * Collaborators ConversationPersistence cannot build for itself.
 *
 * Extracted from `createServices` rather than inlined there because that
 * function is at its `max-lines-per-function` ceiling, and the rule is to move
 * code out rather than compress the reasoning that explains it.
 */
function buildPersistenceDeps(replyResolver: ReplyResolutionService): ConversationPersistenceDeps {
  return {
    resolveForwardedAuthorPersonalityId: buildForwardedAuthorResolver(replyResolver),
  };
}

/**
 * The single definition of "which of OUR personalities authored this forwarded
 * message's original?".
 *
 * Two consumers resolve forward attribution — the persistence path (a forward
 * the bot processed) and the extended-context fetch path (a forward it only
 * ever saw in the fetch window) — and they must not drift, because this
 * function carries the access-control semantics of the attribution.
 *
 * Access control keys off the FORWARDER, who is who the attribution is shown
 * to — resolving with anyone else's id could name a character they cannot
 * otherwise see. The original arrives already fetched, so this takes the
 * post-fetch entry point rather than the reply-shaped one that would re-fetch
 * against the wrong channel.
 */
function buildForwardedAuthorResolver(
  replyResolver: ReplyResolutionService
): ForwardedAuthorPersonalityResolver {
  return async (original, viewerId, isDM) =>
    (await replyResolver.resolveFromReferencedMessage(original, viewerId, isDM))?.id;
}

/**
 * Extracted from `createServices` for the same reason as
 * {@link buildPersistenceDeps}: that function sits at its
 * `max-lines-per-function` ceiling, so collaborators it can't build inline move
 * out rather than having their reasoning compressed.
 */
function buildContextBuilder(
  denylistCache: DenylistCache,
  replyResolver: ReplyResolutionService
): MessageContextBuilder {
  return new MessageContextBuilder(
    getServiceClient(),
    denylistCache,
    buildForwardedAuthorResolver(replyResolver)
  );
}

/**
 * The two pub/sub cache-invalidation subscribers built over the cache Redis
 * client: personality-tier invalidation (which drives the HTTP loader's
 * positive/negative caches) and channel-activation invalidation (needed for
 * horizontal scaling). Grouped for the same reason `createDenylistServices`
 * is — one client, one concern, one line at the call site.
 */
function buildInvalidationServices(
  cacheRedis: Redis,
  routingPersonalityLoader: HttpPersonalityLoader
): {
  cacheInvalidationService: CacheInvalidationService;
  channelActivationCacheInvalidationService: ChannelActivationCacheInvalidationService;
} {
  return {
    cacheInvalidationService: new CacheInvalidationService(cacheRedis, routingPersonalityLoader),
    channelActivationCacheInvalidationService: new ChannelActivationCacheInvalidationService(
      cacheRedis
    ),
  };
}

function buildCacheServices(
  cacheRedis: Redis,
  routingPersonalityLoader: HttpPersonalityLoader
): {
  cacheInvalidationService: CacheInvalidationService;
  channelActivationCacheInvalidationService: ChannelActivationCacheInvalidationService;
  denylistCache: DenylistCache;
  denylistCacheInvalidationService: DenylistCacheInvalidationService;
  maintenanceFlag: MaintenanceFlag;
} {
  return {
    ...buildInvalidationServices(cacheRedis, routingPersonalityLoader),
    ...createDenylistServices(cacheRedis),
    maintenanceFlag: new MaintenanceFlag(cacheRedis),
  };
}

/**
 * BullMQ Queue handle for authoritative job-state polling — boot-time
 * rehydration (MultiTagRecovery) and the coordinator's safety-timeout
 * last-chance re-poll. Its lifecycle is owned by the composition root and it
 * is closed in the shutdown sequence. Mirrors the existing BullMQ-config
 * pattern in JobFailureListener — same QUEUE_NAME + same ioredis connection
 * config derived from REDIS_URL. Extracted alongside `buildCacheRedis` so its
 * non-null-assertion suppression doesn't bloat the main wiring body.
 */
function buildStateQueue(): Queue {
  return new Queue(envConfig.QUEUE_NAME, {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- REDIS_URL validated by validateRedisUrl() in buildCacheRedis() above
    connection: createBullMQRedisConfig(parseRedisUrl(envConfig.REDIS_URL!)),
  });
}

/**
 * The two paths that tell a user about a reply that will never arrive: the
 * failure listener (BullMQ terminal events) and the orphan-sweep notifier.
 * Returns the listener, which the composition root starts and stops.
 */
function buildLostReplyHandlers(
  deps: OrphanedJobNotifierDeps & { coordinator: MultiTagCoordinator }
): JobFailureListener {
  const notifier = new OrphanedJobNotifier({
    jobTracker: deps.jobTracker,
    orderingService: deps.orderingService,
    messageHandler: deps.messageHandler,
    queue: deps.queue,
    persistence: deps.persistence,
    isResultInFlight: deps.isResultInFlight,
  });
  deps.jobTracker.setOrphanHandler(jobId => notifier.handle(jobId));

  return new JobFailureListener(
    deps.jobTracker,
    deps.orderingService,
    deps.coordinator,
    deps.messageHandler
  );
}

export function createServices(client: Client): Services {
  // Composition Root. bot-client never touches Prisma — all DB-backed work
  // goes through the gateway's internal endpoints (HTTP), so there is no
  // PrismaClient here.

  // Initialize Redis for cache invalidation
  const cacheRedis = buildCacheRedis();

  // Core infrastructure
  const webhookManager = new WebhookManager(client);
  const responseOrderingService = new ResponseOrderingService();
  const resultsListener = new ResultsListener();
  // jobFailureListener is constructed AFTER the multi-tag coordinator below
  // — it needs the coordinator to route live multi-tag slot failures
  // through `handleJobResult` instead of leaving them to the 10-min safety
  // timeout. See its module-level docstring for the dual-routing story.

  // Routing-read loader: personality resolution for routing (mention parsing,
  // reply resolution, activation, multi-tag recovery, /chat) goes
  // through the gateway's internal endpoint with positive/negative caching
  // instead of direct Prisma.
  const routingPersonalityLoader = new HttpPersonalityLoader();

  const responseSender = new DiscordResponseSender(webhookManager);

  // Job tracking + its restart-recovery stack. The tracker's slots are
  // in-memory, so without the Redis mirror wired in here a restart erases
  // every in-flight single-personality job's delivery target and its result
  // is dropped on arrival (TASK-821). `botRedis` (not `cacheRedis`): durable
  // bot state, the same client MultiTagPersistence uses.
  const { jobTracker, singleJobRecovery } = buildJobTrackingStack({
    redis: botRedis,
    orderingService: responseOrderingService,
    personalityService: routingPersonalityLoader,
    discordClient: client,
    responseSender,
  });

  const caches = buildCacheServices(cacheRedis, routingPersonalityLoader);

  // DM channel cache warmer — pre-establishes Discord.js's internal channel
  // cache for any user we encounter, so subsequent plain-text DMs can be
  // resolved by MessageCreateAction.getChannel(). See DMCacheWarmer.ts for
  // the full diagnosis narrative.
  const dmCacheWarmer = new DMCacheWarmer();

  // Message handling services
  // Constructed BEFORE both consumers of forward attribution (the context
  // builder and persistence): a forwarded message's quote is attributed by
  // resolving the message it points at, and this is the service that knows how
  // to map that back to a personality.
  const replyResolver = new ReplyResolutionService(routingPersonalityLoader);
  const contextBuilder = buildContextBuilder(caches.denylistCache, replyResolver);
  const voiceTranscription = new VoiceTranscriptionService();
  const persistence = new ConversationPersistence(buildPersistenceDeps(replyResolver));

  // Shared per-slot delivery (MessageHandler, MultiTagCoordinator, and the
  // chat pipeline's in-character error delivery). Built before the pipeline.
  const slotDelivery = new SlotDeliveryService({ responseSender, persistence });

  // Personality chat pipeline (manager + Discord-shape adapter).
  const { personalityChatManager, personalityHandler } = buildPersonalityChatPipeline({
    contextBuilder,
    persistence,
    denylistCache: caches.denylistCache,
    jobTracker,
    slotDelivery,
  });

  const multiTagStateQueue = buildStateQueue();

  const dmWorkers = createDmWorkers(client);

  // Multi-tag stack: coordinator + Redis persistence + recovery service.
  // Persistence is shared with DMSessionProcessor (backfill sentinel).
  // Recovery's `run()` is invoked later in start() AFTER `client.login()`.
  const {
    coordinator: multiTagCoordinator,
    persistence: multiTagPersistence,
    recovery: multiTagRecovery,
  } = buildMultiTagStack({
    redis: botRedis,
    chatManager: personalityChatManager,
    jobTracker,
    orderingService: responseOrderingService,
    slotDelivery,
    personalityService: routingPersonalityLoader,
    discordClient: client,
    stateQueue: multiTagStateQueue,
  });

  // Message-handling stack: processor chain (order matters) + MessageHandler.
  const messageHandler = buildMessageHandler({
    denylistCache: caches.denylistCache,
    voiceTranscription,
    personalityLoader: routingPersonalityLoader,
    replyResolver,
    personalityHandler,
    multiTagPersistence,
    responseSender,
    persistence,
    jobTracker,
    slotDelivery,
    coordinator: multiTagCoordinator,
    personalityService: routingPersonalityLoader,
    client,
    maintenanceFlag: caches.maintenanceFlag,
  });

  // Live failure routing: now that both the coordinator and messageHandler
  // exist, wire the failure listener so it can route multi-tag slot failures
  // through `coordinator.handleJobResult`, and single-tag (legacy) failures
  // through `messageHandler.handleJobResult`, instead of leaving either kind
  // of hard failure silent to the user. The same call registers the notifier
  // for single jobs the tracker's orphan sweep finds with no result.
  const jobFailureListener = buildLostReplyHandlers({
    jobTracker,
    orderingService: responseOrderingService,
    coordinator: multiTagCoordinator,
    messageHandler,
    queue: multiTagStateQueue,
    persistence: multiTagPersistence,
    isResultInFlight: jobId => resultsListener.hasInFlightJob(jobId),
  });

  // Register services for global access (used by slash commands)
  registerServices({
    jobTracker,
    webhookManager,
    personalityService: routingPersonalityLoader,
    messageContextBuilder: contextBuilder,
    conversationPersistence: persistence,
    denylistCache: caches.denylistCache,
  });

  return {
    messageHandler,
    jobTracker,
    resultsListener,
    jobFailureListener,
    responseOrderingService,
    voiceTranscription,
    webhookManager,
    cacheRedis,
    ...caches,
    multiTagCoordinator,
    multiTagPersistence,
    multiTagRecovery,
    singleJobRecovery,
    multiTagStateQueue,
    ...dmWorkers,
    dmCacheWarmer,
  };
}
