/**
 * Tzurot-prefixed voices at the audio providers (ElevenLabs, Mistral).
 *
 * Used by the user voice routes (list, clear, delete), voice resolution, and
 * account erasure (`purgeProviderVoices`, which removes the bot-made copies
 * from a user's own provider accounts before their keys are dropped).
 */

import { TTS_VOICE_NAME_PREFIX } from '@tzurot/common-types/constants/ai';
import { parseTtsVoiceName } from '@tzurot/common-types/utils/ttsVoiceKey';
import { type AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { ErrorCode } from '../types.js';
import { type ErrorResponse } from './errorResponses.js';
import { listElevenLabsTzurotVoices, deleteElevenLabsVoice } from './elevenLabsVoicesClient.js';
import { listMistralTzurotVoices, deleteMistralVoice } from './mistralVoicesClient.js';

const logger = createLogger('VoicesRoute');

/** Max concurrent provider-API delete calls per batch in bulk clear */
const DELETE_BATCH_SIZE = 5;

/**
 * Provider-tagged voice entry returned to bot-client. The `provider` field
 * lets the autocomplete / delete handlers know which API to talk to without
 * a separate lookup.
 */
interface TaggedVoice {
  provider: AudioProviderId;
  voiceId: string;
  name: string;
  slug: string;
}

/** The plain character slug in a Tzurot voice name, without the sample version. */
function slugOfVoiceName(name: string): string {
  return parseTtsVoiceName(name)?.slug ?? name;
}

/**
 * Per-provider warning surfaced to bot-client when one provider's fetch
 * failed but the request as a whole succeeded (e.g., working ElevenLabs key
 * + bad Mistral key returns ElevenLabs voices with a "Mistral unavailable"
 * warning). Without this, a user with an expired key sees fewer voices and
 * has no signal that something's wrong.
 */
interface ProviderWarning {
  provider: AudioProviderId;
  message: string;
}

/**
 * Map a provider's error response to a clean user-facing warning message.
 * The provider name is added by the consumer (`Mistral: ...`), so messages
 * here describe only the failure shape, not which provider failed.
 *
 * Exported for direct unit-test coverage: the fallback ("Couldn't load
 * voices") branch isn't reachable through the route tests because both
 * voice clients only emit UNAUTHORIZED and INTERNAL_ERROR, but the branch
 * remains as defensive code for future error codes.
 */
export function describeProviderError(errorResponse: ErrorResponse): string {
  if (errorResponse.error === ErrorCode.UNAUTHORIZED) {
    return 'API key invalid or expired';
  }
  if (errorResponse.error === ErrorCode.INTERNAL_ERROR) {
    return 'Provider temporarily unavailable';
  }
  return "Couldn't load voices";
}

// ===== Provider-fanout helpers =============================================

/**
 * Per-provider list dispatch. Exhaustive switch with `never`-typed default
 * so adding a new `AudioProviderId` value surfaces a compile error here
 * rather than silently being skipped on list/clear. Mirrors
 * `deleteVoiceAtProvider`'s exhaustiveness pattern. Normalizes the per-API
 * shape (ElevenLabs `voice_id`, Mistral `voiceId`) to the unified
 * `TaggedVoice` shape at the source.
 */
async function listVoicesForProvider(
  provider: AudioProviderId,
  apiKey: string
): Promise<{ voices: TaggedVoice[]; totalVoices: number } | { errorResponse: ErrorResponse }> {
  switch (provider) {
    case 'elevenlabs': {
      const result = await listElevenLabsTzurotVoices(apiKey);
      if ('errorResponse' in result) {
        return result;
      }
      return {
        voices: result.voices.map(v => ({
          provider: 'elevenlabs',
          voiceId: v.voice_id,
          name: v.name,
          slug: slugOfVoiceName(v.name),
        })),
        totalVoices: result.totalVoices,
      };
    }
    case 'mistral': {
      const result = await listMistralTzurotVoices(apiKey, TTS_VOICE_NAME_PREFIX);
      if ('errorResponse' in result) {
        return result;
      }
      return {
        voices: result.voices.map(v => ({
          provider: 'mistral',
          voiceId: v.voiceId,
          name: v.name,
          slug: slugOfVoiceName(v.name),
        })),
        totalVoices: result.totalVoices,
      };
    }
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unsupported audio provider: ${String(_exhaustive)}`);
    }
  }
}

/**
 * Fetch tzurot-prefixed cloned voices from every provider the user has a
 * BYOK key for, tagging each voice with its provider. Used by both list and
 * clear handlers.
 *
 * Auth-error responses are surfaced as `errorResponse` only when ALL
 * providers fail (otherwise success-with-fewer-results is the right shape
 * — a working ElevenLabs key + bad Mistral key shouldn't break the listing
 * the user's actual ElevenLabs voices).
 */
export async function fetchAllTzurotVoices(keys: Map<AudioProviderId, string>): Promise<{
  voices: TaggedVoice[];
  totalVoicesByProvider: Map<AudioProviderId, number>;
  warnings: ProviderWarning[];
}> {
  const tagged: TaggedVoice[] = [];
  const totals = new Map<AudioProviderId, number>();
  const warnings: ProviderWarning[] = [];

  // Fan out per-provider fetches in parallel. Sequential `for...of` made a
  // user with both ElevenLabs + Mistral keys wait ~500-1000ms per provider
  // serially; parallelizing halves the wall-clock latency.
  const settled = await Promise.allSettled(
    [...keys].map(async ([provider, apiKey]) => {
      const result = await listVoicesForProvider(provider, apiKey);
      return { provider, result };
    })
  );

  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      // Defensive: listVoicesForProvider catches everything internally and
      // returns `{ errorResponse }`, so this branch shouldn't fire. Log and
      // skip rather than failing the whole list.
      logger.warn({ err: outcome.reason }, 'listVoicesForProvider rejected unexpectedly');
      continue;
    }
    const { provider, result } = outcome.value;
    if ('errorResponse' in result) {
      logger.warn(
        { provider, errorResponse: result.errorResponse },
        'Skipping provider — fetch failed'
      );
      warnings.push({ provider, message: describeProviderError(result.errorResponse) });
      continue;
    }
    totals.set(provider, result.totalVoices);
    tagged.push(...result.voices);
  }

  return { voices: tagged, totalVoicesByProvider: totals, warnings };
}

/** Per-provider single-voice delete dispatch.
 *  Exhaustive switch with `never`-typed default so adding a new
 *  `AudioProviderId` value surfaces a compile error here rather than
 *  silently routing to a wrong provider's API. */
export async function deleteVoiceAtProvider(
  provider: AudioProviderId,
  apiKey: string,
  voiceId: string
): Promise<globalThis.Response> {
  switch (provider) {
    case 'elevenlabs':
      return deleteElevenLabsVoice(apiKey, voiceId);
    case 'mistral':
      return deleteMistralVoice(apiKey, voiceId);
    default: {
      const _exhaustive: never = provider;
      throw new Error(`Unsupported audio provider: ${String(_exhaustive)}`);
    }
  }
}

/**
 * Delete one voice at its provider during bulk clear.
 *
 * A 404 means the voice is already absent (deleted concurrently, or a stale
 * listing entry) — the purge goal for it is met, so it's not a failure, but
 * it was NOT deleted by this run and must not inflate the `deleted` count.
 */
async function deleteOneVoiceForClear(
  voice: TaggedVoice,
  keys: Map<AudioProviderId, string>
): Promise<'deleted' | 'already-gone'> {
  const apiKey = keys.get(voice.provider);
  if (apiKey === undefined) {
    // Defensive: voice came from fetchAllTzurotVoices, so its provider had a key.
    // If it disappeared mid-clear, fail loudly with a meaningful message.
    throw new Error(`${voice.name}: ${voice.provider} key disappeared mid-clear`);
  }
  const response = await deleteVoiceAtProvider(voice.provider, apiKey, voice.voiceId);
  if (response.status === 404) {
    return 'already-gone';
  }
  if (!response.ok) {
    // Surface actionable messages — "429" alone is meaningless to end users.
    // voice.name is safe to embed: it's tzurot-prefix-filtered (no user-controlled
    // injection risk).
    const detail =
      response.status === 429
        ? `${voice.name} (${voice.provider}): rate limited — try again shortly`
        : `${voice.name} (${voice.provider}): ${response.status}`;
    throw new Error(detail);
  }
  return 'deleted';
}

/**
 * Delete voices in small batches (balancing speed vs provider rate limits)
 * and tally outcomes. Bot-client uses GATEWAY_TIMEOUTS.BULK_OPERATION (30s)
 * for this call; gateway timeout would abort but deletions continue
 * server-side.
 */
export async function deleteVoicesInBatches(
  voices: TaggedVoice[],
  keys: Map<AudioProviderId, string>
): Promise<{ deleted: number; alreadyGone: number; errors: string[] }> {
  let deleted = 0;
  let alreadyGone = 0;
  const errors: string[] = [];

  for (let i = 0; i < voices.length; i += DELETE_BATCH_SIZE) {
    const batch = voices.slice(i, i + DELETE_BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(async voice => deleteOneVoiceForClear(voice, keys))
    );

    for (const result of results) {
      if (result.status !== 'fulfilled') {
        errors.push(result.reason instanceof Error ? result.reason.message : 'Unknown error');
      } else if (result.value === 'already-gone') {
        alreadyGone++;
      } else {
        deleted++;
      }
    }
  }

  return { deleted, alreadyGone, errors };
}

/** Wall-clock budget for one account's provider purge at erase time. */
const PURGE_BUDGET_MS = 30_000;

/**
 * Delete every tzurot-prefixed voice in the given provider accounts. Used when
 * an account is erased: its provider keys vanish with the user row, so nothing
 * can clean these voices up later.
 *
 * Never throws. Resolves 'incomplete' when any listing or delete failed, a
 * provider's listing was rejected, the work threw, or the budget ran out. Work
 * still running at the budget may finish in the background; its promise is
 * handled here, so nothing rejects unhandled. Logs counts and provider ids only.
 */
export async function purgeProviderVoices(
  keys: Map<AudioProviderId, string>
): Promise<'done' | 'incomplete'> {
  if (keys.size === 0) {
    return 'done';
  }

  const work = runPurge(keys).catch((error: unknown) => {
    logger.warn(
      { providers: [...keys.keys()], errorName: error instanceof Error ? error.name : 'unknown' },
      'Provider voice purge failed'
    );
    return 'incomplete' as const;
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<'incomplete'>(resolve => {
    timer = setTimeout(() => {
      logger.warn(
        { providers: [...keys.keys()], budgetMs: PURGE_BUDGET_MS },
        'Provider voice purge ran out of budget'
      );
      resolve('incomplete');
    }, PURGE_BUDGET_MS);
  });
  try {
    return await Promise.race([work, budget]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The list-then-delete pass behind `purgeProviderVoices`. It can throw; the
 * caller catches that and maps it to 'incomplete'.
 */
async function runPurge(keys: Map<AudioProviderId, string>): Promise<'done' | 'incomplete'> {
  const { voices, totalVoicesByProvider, warnings } = await fetchAllTzurotVoices(keys);
  const { deleted, alreadyGone, errors } = await deleteVoicesInBatches(voices, keys);
  const providers = [...keys.keys()];
  const missingListing = providers.some(provider => !totalVoicesByProvider.has(provider));

  logger.info(
    {
      providers,
      tzurotCount: voices.length,
      deleted,
      alreadyGone,
      warningCount: warnings.length,
      errorCount: errors.length,
    },
    'Purged provider voices for erased account'
  );
  return warnings.length === 0 && errors.length === 0 && !missingListing ? 'done' : 'incomplete';
}
