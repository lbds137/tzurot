/**
 * AI Worker - Main Entry Point
 *
 * This service:
 * 1. Connects to pgvector for vector memory
 * 2. Initializes the RAG service
 * 3. Listens to BullMQ queue for AI generation jobs
 * 4. Processes jobs and returns results
 * 5. Runs scheduled job to retry pending memory storage
 */

import { Worker, type Job, Queue } from 'bullmq';
import { PgvectorMemoryAdapter } from './services/PgvectorMemoryAdapter.js';
import { LocalEmbeddingService } from '@tzurot/embeddings';
import { AIJobProcessor } from './jobs/AIJobProcessor.js';
import { PendingMemoryProcessor } from './jobs/PendingMemoryProcessor.js';
import { NullVectorReembedder } from './jobs/NullVectorReembedder.js';
import type { OwnerAlertPublisher } from './jobs/ownerAlertPublisher.js';
import { setupBackgroundQueues, disposeBackgroundQueues } from './jobs/backgroundQueues.js';
import type { ArchiveSummaryTrigger } from './services/archiveSummary/ArchiveSummaryTrigger.js';
import { registerJobSchedulers } from './jobs/scheduledJobSchedule.js';
import { buildScheduledJobHandlers } from './jobs/scheduledJobDispatch.js';
import { alertIfForgottenMemoryEraseDisabledInProd } from './jobs/forgottenMemoryEraseGuard.js';
import { runScheduledJob } from './jobs/scheduledJobRun.js';
import { logZaiFreeTierBootCoherence } from './services/ZaiFreeTierAdmission.js';
import { getConfig } from '@tzurot/common-types/config/config';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import {
  AI_REPLY_FAILED_RETENTION,
  QUEUE_CONFIG,
  SCHEDULED_QUEUE_NAME,
} from '@tzurot/common-types/constants/queue';
import { JOB_SCHEDULE } from '@tzurot/common-types/constants/scheduledJobs';
import { HealthStatus } from '@tzurot/common-types/constants/service';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { createPrismaClient, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { registerSystemSettings } from '@tzurot/common-types/services/SystemSettingsService';
import {
  DescriptionPromptService,
  registerDescriptionPrompt,
} from './services/DescriptionPromptService.js';
import { type AnyJobData } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { registerProcessLifecycle } from '@tzurot/common-types/utils/processLifecycle';
import {
  parseRedisUrl,
  createBullMQRedisConfig,
  createIORedisClient,
} from '@tzurot/common-types/utils/redis';
import { validateRequiredEnvVars, buildHealthResponse, checkVoiceEngineHealth } from './startup.js';
import { setupCacheInvalidation } from './cacheInvalidation.js';

// ============================================================================
// TYPES
// ============================================================================

/** Result of scheduled jobs setup */
interface ScheduledJobsResult {
  scheduledQueue: Queue;
  scheduledWorker: Worker;
}

const logger = createLogger('ai-worker');
const envConfig = getConfig();

// Validate required environment variables at startup
validateRequiredEnvVars();

// eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- REDIS_URL is validated by validateRequiredEnvVars() above, but TypeScript can't infer the narrowed type across function boundaries
const parsedUrl = parseRedisUrl(envConfig.REDIS_URL!);

const redisConfig = createBullMQRedisConfig({
  host: parsedUrl.host,
  port: parsedUrl.port,
  password: parsedUrl.password,
  username: parsedUrl.username,
  db: parsedUrl.db,
  // family: default (6) comes from the shared resolver — Railway's IPv6
  // private network; REDIS_IP_FAMILY overrides for IPv4-only dev hosts.
});

// Configuration from environment
const config = {
  redis: redisConfig,
  worker: {
    concurrency: envConfig.WORKER_CONCURRENCY,
    queueName: envConfig.QUEUE_NAME,
  },
};

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Initialize vector memory manager with health check
 * @param prisma - Database client
 * @param embeddingService - Local embedding service for generating vectors
 */
async function initializeVectorMemory(
  prisma: PrismaClient,
  embeddingService: LocalEmbeddingService,
  archiveSummaryTrigger: ArchiveSummaryTrigger
): Promise<PgvectorMemoryAdapter | undefined> {
  logger.info('Initializing pgvector memory connection...');

  try {
    const memoryManager = new PgvectorMemoryAdapter(
      prisma,
      embeddingService,
      archiveSummaryTrigger
    );
    const healthy = await memoryManager.healthCheck();

    if (healthy) {
      logger.info('Pgvector memory initialized successfully');
      return memoryManager;
    } else {
      logger.warn('Pgvector health check failed');
      logger.warn('Continuing without vector memory - responses will have no long-term memory');
      return undefined;
    }
  } catch (error) {
    logger.error({ err: error }, 'Failed to initialize pgvector memory');
    logger.warn('Continuing without vector memory - responses will have no long-term memory');
    return undefined;
  }
}

/**
 * Initialize local embedding service for semantic duplicate detection
 * This runs the bge-small-en-v1.5 model in a Worker Thread to avoid blocking
 */
async function initializeLocalEmbedding(): Promise<LocalEmbeddingService | undefined> {
  logger.info('Initializing local embedding service...');

  try {
    const embeddingService = new LocalEmbeddingService();
    const initialized = await embeddingService.initialize();

    if (initialized) {
      logger.info('Local embedding service initialized successfully');
      return embeddingService;
    } else {
      logger.warn('Local embedding service failed to initialize');
      logger.warn('Continuing without local embeddings - semantic duplicate detection disabled');
      return undefined;
    }
  } catch (error) {
    logger.error({ err: error }, 'Failed to initialize local embedding service');
    logger.warn('Continuing without local embeddings - semantic duplicate detection disabled');
    return undefined;
  }
}

/**
 * Create the main BullMQ worker with event handlers
 */
function createMainWorker(jobProcessor: AIJobProcessor): Worker {
  // Worker uses broad types because it handles standard AI jobs (AnyJobData)
  // and account-export jobs (AccountExportJobData), which have different structures
  const worker = new Worker(
    config.worker.queueName,
    async (job: Job) => jobProcessor.processJob(job as Job<AnyJobData>),
    {
      connection: config.redis,
      concurrency: config.worker.concurrency,
      removeOnComplete: { count: QUEUE_CONFIG.COMPLETED_HISTORY_LIMIT },
      removeOnFail: AI_REPLY_FAILED_RETENTION,
      lockDuration: TIMEOUTS.WORKER_LOCK_DURATION,
      // Explicit BullMQ default: a deploy-killed job gets exactly ONE
      // stall-recovery re-run; a second stall fails it with a real error
      // (which propagates to the coordinator) instead of looping.
      maxStalledCount: 1,
    }
  );

  worker.on('ready', () => {
    logger.info(
      { queueName: config.worker.queueName, concurrency: config.worker.concurrency },
      'Worker ready'
    );
  });

  worker.on('active', (job: Job) => {
    const jobType = (job.data as Record<string, unknown>).jobType ?? job.name;
    logger.debug({ jobId: job.id ?? 'unknown', jobType }, 'Processing job');
  });

  worker.on('completed', (job: Job, result: unknown) => {
    const anyResult = result as Record<string, unknown> | undefined;
    logger.info(
      {
        requestId: anyResult?.requestId,
        processingTime: (anyResult?.metadata as Record<string, unknown> | undefined)
          ?.processingTimeMs,
      },
      `Job ${job.id ?? 'unknown'} completed`
    );
  });

  worker.on('failed', (job: Job | undefined, error: Error) => {
    const jobId = job?.id ?? 'unknown';
    logger.error({ err: error }, `Job ${jobId} failed`);
  });

  // Stall = the job's lock expired, meaning its owning process died
  // (deploy, crash, OOM) — a live worker auto-renews. BullMQ re-queues the
  // job: it re-runs, unless the stall limit was already exceeded, in which
  // case it fails on pickup ("job stalled more than allowable limit").
  // This log is the deploy-orphan recovery trail.
  worker.on('stalled', (jobId: string) => {
    logger.warn({ jobId }, 'Job stalled (owning process died) — re-queued');
  });

  worker.on('error', (error: Error) => {
    logger.error({ err: error }, 'Worker error');
  });

  return worker;
}

/**
 * Set up scheduled jobs queue and worker for periodic maintenance tasks
 */
async function setupScheduledJobs(
  pendingMemoryProcessor: PendingMemoryProcessor,
  prisma: PrismaClient,
  nullVectorReembedder: NullVectorReembedder,
  ownerAlerts: OwnerAlertPublisher,
  cacheRedis: ReturnType<typeof createIORedisClient>
): Promise<ScheduledJobsResult> {
  const scheduledQueue = new Queue(SCHEDULED_QUEUE_NAME, { connection: config.redis });

  const handlers = buildScheduledJobHandlers({
    pendingMemoryProcessor,
    prisma,
    nullVectorReembedder,
    ownerAlerts,
    forgottenMemoryEraseConfig: envConfig,
  });

  const scheduledWorker = new Worker(
    SCHEDULED_QUEUE_NAME,
    async (job: Job) => runScheduledJob({ handlers, redis: cacheRedis, ownerAlerts }, job.name),
    {
      connection: config.redis,
      removeOnComplete: { count: QUEUE_CONFIG.SCHEDULED_COMPLETED_LIMIT },
      removeOnFail: { count: QUEUE_CONFIG.SCHEDULED_FAILED_LIMIT },
    }
  );

  scheduledWorker.on('completed', (job: Job, result: unknown) => {
    logger.info({ result }, `Job ${job.name} completed`);
  });

  scheduledWorker.on('failed', (job: Job | undefined, error: Error) => {
    logger.error({ err: error }, `Job ${job?.name} failed`);
  });

  await registerJobSchedulers(scheduledQueue);

  // Derived from the schedule table so this line can't silently omit a job.
  logger.info(
    {
      schedule: Object.fromEntries(JOB_SCHEDULE.map(j => [j.name, j.pattern])),
    },
    'Scheduled jobs configured'
  );

  return { scheduledQueue, scheduledWorker };
}

function logStartupConfig(): void {
  logger.info('Starting AI Worker service...');

  logger.info(
    {
      redis: {
        host: config.redis.host,
        port: config.redis.port,
        hasPassword: config.redis.password !== undefined && config.redis.password.length > 0,
      },
      worker: config.worker,
    },
    'Configuration'
  );
}

/**
 * Initialize the AI worker
 */
async function main(): Promise<void> {
  logStartupConfig();

  // Initialize core infrastructure
  // ai-worker owns its PrismaClient: constructed here, injected into every
  // service that needs DB access, disposed in the shutdown handler below.
  const { prisma, dispose: disposePrisma } = createPrismaClient();
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- REDIS_URL is validated at startup by validateRequiredEnvVars(), but TypeScript can't track validation across function boundaries
  const cacheRedis = createIORedisClient(envConfig.REDIS_URL!, 'AiWorkerCacheRedis', logger);

  // Set up cache invalidation for all resolvers
  const cacheResult = await setupCacheInvalidation({ cacheRedis, prisma });
  const {
    apiKeyResolver,
    llmConfigResolver,
    ttsConfigResolver,
    sttResolver,
    personaResolver,
    cascadeResolver,
    systemSettings,
    cleanupFns,
  } = cacheResult;

  // Expose the wired instance to module-level singletons and free functions
  // (quota options, pipeline floors, extraction gates) that can't take
  // constructor injection — see registerSystemSettings' doc for the contract.
  registerSystemSettings(systemSettings);

  // Same contract, same reason: describeImage sits several layers below
  // anything holding a Prisma client, and a vision description must be framed
  // by the INSTANCE rather than by whichever personality triggered it.
  //
  // Primed BEFORE registration, mirroring systemSettings.prime(). An unprimed
  // read returns undefined, which means "send no system message" — the right
  // steady-state answer for an unconfigured instance, the wrong one during a
  // cold start, and the resulting description is CACHED and reused by every
  // other personality. Without this await, every deploy would mint a window of
  // unframed descriptions that outlive the boot they came from.
  // refresh() swallows its own errors, so boot cannot die here.
  const descriptionPrompt = new DescriptionPromptService(prisma);
  await descriptionPrompt.refresh();
  registerDescriptionPrompt(descriptionPrompt);

  // Initialize local embedding service (required for both vector memory and duplicate detection)
  const localEmbeddingService = await initializeLocalEmbedding();

  // Background queues (fact extraction + memory-archive summarizer) construct
  // BEFORE vector memory: the summarizer's trigger must exist before
  // PgvectorMemoryAdapter is built, since the write-path tail-call needs it.
  // Fact extraction's assembly always constructs when the embedding service
  // is up; the runtime `extractionEnabled`/`archiveSummary*` system settings
  // are the kill switches, checked per trigger-fire.
  logZaiFreeTierBootCoherence(getConfig());
  const backgroundQueues = setupBackgroundQueues(
    prisma,
    cacheRedis,
    redisConfig,
    localEmbeddingService
  );
  await alertIfForgottenMemoryEraseDisabledInProd(
    envConfig,
    backgroundQueues.ownerAlerts.publisher
  );

  // Initialize vector memory (depends on embedding service)
  // If embedding service failed, vector memory also cannot work
  const memoryManager =
    localEmbeddingService !== undefined
      ? await initializeVectorMemory(
          prisma,
          localEmbeddingService,
          backgroundQueues.archiveSummary.trigger
        )
      : undefined;

  if (localEmbeddingService !== undefined && memoryManager === undefined) {
    logger.warn('Embedding service ready but vector memory failed');
  }

  // Create job processor and main worker
  const jobProcessor = new AIJobProcessor({
    prisma,
    memoryManager,
    apiKeyResolver,
    configResolver: llmConfigResolver,
    ttsConfigResolver,
    sttResolver,
    personaResolver,
    embeddingService: localEmbeddingService,
    cascadeResolver,
    extractionTrigger: backgroundQueues.factExtraction?.trigger,
  });
  const worker = createMainWorker(jobProcessor);

  // Set up pending memory processing
  const pendingMemoryProcessor = new PendingMemoryProcessor(prisma, memoryManager);
  const initialStats = await pendingMemoryProcessor.getStats();
  logger.info({ stats: initialStats }, 'Initial pending memory stats');

  if (initialStats.total > 0) {
    void pendingMemoryProcessor
      .processPendingMemories()
      .then(stats => logger.info({ stats }, 'Startup pending memory processing complete'))
      .catch(err => logger.error({ err }, 'Startup pending memory processing failed'));
  }

  // Set up scheduled jobs
  const nullVectorReembedder = new NullVectorReembedder(prisma, memoryManager);
  const { scheduledQueue, scheduledWorker } = await setupScheduledJobs(
    pendingMemoryProcessor,
    prisma,
    nullVectorReembedder,
    backgroundQueues.ownerAlerts.publisher,
    cacheRedis
  );

  // Start health server if enabled
  if (envConfig.ENABLE_HEALTH_SERVER) {
    await startHealthServer(memoryManager, worker);
  }

  // Pure dispose sequence — guard, hard-exit backstop, and exit semantics
  // live in registerProcessLifecycle. 'crash' policy: a worker's unhandled
  // rejection exits 1 (BullMQ re-queues in-flight jobs via lock expiry) —
  // Railway restarting a dead process is the recovery path.
  const dispose = async (): Promise<void> => {
    await worker.close();
    await scheduledWorker.close();
    await scheduledQueue.close();
    await disposeBackgroundQueues(backgroundQueues);
    await pendingMemoryProcessor.disconnect();
    if (localEmbeddingService !== undefined) {
      await localEmbeddingService.shutdown();
    }
    await Promise.all(cleanupFns.map(fn => fn()));
    cacheRedis.disconnect();
    // Dispose last: the workers above have stopped consuming jobs, so nothing
    // else holds the pool. dispose() stops the pool-stats gauge + $disconnects.
    await disposePrisma();
    logger.info('All connections closed');
  };

  registerProcessLifecycle({ logger, dispose, rejectionPolicy: 'crash' });

  // Non-blocking voice engine health check (one-shot, no polling)
  void checkVoiceEngineHealth();

  logger.info('AI Worker is fully operational! 🚀');
}

/**
 * Start a simple HTTP server for health checks
 */
async function startHealthServer(
  memoryManager: PgvectorMemoryAdapter | undefined,
  worker: Worker
): Promise<void> {
  const http = await import('http');
  const port = envConfig.PORT;

  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.url === '/health') {
        try {
          const memoryDisabled = memoryManager === undefined;
          const memoryHealthy = memoryDisabled ? true : await memoryManager.healthCheck();
          const workerHealthy = !worker.isPaused();

          const health = buildHealthResponse(memoryHealthy, workerHealthy, memoryDisabled);
          const status = health.status === HealthStatus.Healthy ? 200 : 503;

          res.writeHead(status, { 'Content-Type': CONTENT_TYPES.JSON });
          res.end(JSON.stringify(health));
        } catch (error) {
          res.writeHead(500, { 'Content-Type': CONTENT_TYPES.JSON });
          res.end(JSON.stringify({ status: HealthStatus.Error, error: String(error) }));
        }
      } else {
        res.writeHead(404);
        res.end('Not Found');
      }
    })();
  });

  server.listen(port, () => {
    logger.info({ port }, 'Health check server listening');
  });
}

// Start the worker
main().catch((error: unknown) => {
  logger.fatal({ err: error }, 'Fatal error during startup');
  process.exit(1);
});
