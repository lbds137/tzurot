/**
 * Voice Cleanup Job
 *
 * Deletes every stored voice copy of each slug in the payload except the
 * version the slug uses at the moment the job runs. Enqueued by api-gateway
 * when a character's voice sample is replaced or removed, its slug changes,
 * or it is deleted. The delay on that enqueue lets a reply already using the
 * old version finish before its copy goes.
 *
 * Every step is safe to repeat: a BullMQ retry re-runs the whole job, and a
 * slug already cleaned resolves to the same kept version and deletes nothing new.
 */

import type { Job } from 'bullmq';
import {
  voiceCleanupJobDataSchema,
  type VoiceCleanupJobData,
  type VoiceCleanupResult,
} from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { buildVoiceKey } from '@tzurot/common-types/utils/ttsVoiceKey';
import { getVoiceEngineClient } from '../../services/voice/VoiceEngineClient.js';
import { findVoiceVersion } from '../../services/voice/voiceReferenceHelper.js';
import { forgetRegisteredVoices } from '../../services/voice/ttsProviderRegistry.js';

const logger = createLogger('VoiceCleanupJob');

export async function processVoiceCleanupJob(
  job: Job<VoiceCleanupJobData>
): Promise<VoiceCleanupResult> {
  const parsed = voiceCleanupJobDataSchema.safeParse(job.data);
  if (!parsed.success) {
    throw parsed.error;
  }
  const { requestId, slugs } = parsed.data;
  const slugCount = slugs.length;

  const voiceEngine = getVoiceEngineClient();
  if (voiceEngine === null) {
    logger.info({ jobId: job.id, slugCount }, 'Voice engine not configured; nothing to clean up');
    return { requestId, success: true, status: 'no-engine', slugCount };
  }

  for (const slug of slugs) {
    // Keep the version the slug uses now; a null version (no sample) keeps nothing.
    const version = await findVoiceVersion(slug);
    const endpointExists = await voiceEngine.deleteVoices(
      slug,
      version === null ? undefined : buildVoiceKey(slug, version)
    );
    if (!endpointExists) {
      logger.warn(
        { jobId: job.id, slugCount },
        'Voice engine has no voice-delete endpoint; cleanup skipped'
      );
      return { requestId, success: true, status: 'endpoint-missing', slugCount };
    }
    forgetRegisteredVoices(slug);
  }

  logger.info({ jobId: job.id, slugCount }, 'Voice cleanup completed');
  return { requestId, success: true, status: 'cleaned', slugCount };
}
