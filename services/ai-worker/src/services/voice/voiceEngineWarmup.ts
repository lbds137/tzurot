/**
 * Voice Engine Warm-Up
 *
 * Shared utility for waking voice-engine from Railway Serverless sleep.
 * First ping triggers Railway to start the container; subsequent polls
 * wait for model loading (~56s measured cold boot).
 *
 * Used by both TTS (TTSStep) and STT (AudioProcessor) paths.
 */

import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { VoiceEngineClient } from './VoiceEngineClient.js';

const logger = createLogger('VoiceEngineWarmup');

/** Interval between health check polls (ms) */
const DEFAULT_POLL_INTERVAL_MS = 3_000;

export interface WarmupOptions {
  budgetMs?: number;
  pollIntervalMs?: number;
}

export interface WarmupResult {
  /** Whether the requested capability is ready */
  ready: boolean;
  /** Time spent waiting for warmup (milliseconds) */
  elapsedMs: number;
}

/**
 * Wait for voice-engine to become ready by polling /health.
 * First ping wakes Railway Serverless; subsequent polls wait for model loading (~56s).
 * Returns ready status and elapsed time so callers can adapt timeout budgets.
 *
 * Callers should proceed even on `false` — registration/synthesis will fail with
 * a clear error if the engine truly isn't available.
 */
export async function waitForVoiceEngine(
  client: VoiceEngineClient,
  capability: 'asr' | 'tts',
  options?: WarmupOptions
): Promise<WarmupResult> {
  const budgetMs = options?.budgetMs ?? TIMEOUTS.VOICE_ENGINE_WARMUP;
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const startTime = Date.now();
  const deadline = startTime + budgetMs;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt++;
    // getHealth() is error-safe — wraps all errors (ECONNREFUSED, 502, etc.)
    // and returns { asr: false, tts: false }. It never throws, so the loop
    // is resilient to transient network failures during the full boot window.
    const health = await client.getHealth();
    if (health[capability]) {
      return { ready: true, elapsedMs: Date.now() - startTime };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    logger.info(
      { capability, attempt, remainingMs: remaining },
      `Voice engine ${capability.toUpperCase()} not ready — waiting for cold start`
    );
    await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
  }

  logger.warn(
    { capability, attempts: attempt, budgetMs },
    `Voice engine ${capability.toUpperCase()} still not ready after health budget`
  );
  return { ready: false, elapsedMs: Date.now() - startTime };
}
