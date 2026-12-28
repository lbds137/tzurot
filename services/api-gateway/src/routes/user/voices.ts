/**
 * Voice Management Routes
 *
 * Manages cloned voices (tzurot-prefixed) across ALL audio providers a user
 * has BYOK keys for. Currently supports ElevenLabs and Mistral; new audio
 * providers slot in by registering a `VoiceProviderClient` below.
 *
 * Endpoints:
 * - GET /api/user/voices                    — list cloned voices (across all configured providers)
 * - DELETE /api/user/voices/:provider/:voiceId — delete a single voice from the named provider
 * - POST /api/user/voices/clear              — delete ALL tzurot-prefixed voices across all providers
 */

import { type Response as ExpressResponse, type RequestHandler } from 'express';
import { parseTtsVoiceName } from '@tzurot/common-types/utils/ttsVoiceKey';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { isAudioProviderId, type AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type AuthenticatedRequest } from '../../types.js';
import { type ErrorResponse, ErrorResponses } from '../../utils/errorResponses.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendCustomSuccess, sendError } from '../../utils/responseHelpers.js';
import { resolveAudioProviderKeys } from '../../utils/audioProviderKeyResolver.js';
import { getElevenLabsVoice } from '../../utils/elevenLabsVoicesClient.js';
import { getMistralVoice, type MistralCloned } from '../../utils/mistralVoicesClient.js';
import {
  deleteVoiceAtProvider,
  deleteVoicesInBatches,
  fetchAllTzurotVoices,
} from '../../utils/tzurotVoices.js';
import { handleListModels as listModelsImpl } from './voiceModels.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('VoicesRoute');

/** Validates voice IDs across providers — prevents unnecessary API round-trips for garbage input.
 *  Both ElevenLabs (20-char IDs) and Mistral (UUIDs with hyphens) fit this character class. */
const VOICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Per-provider single-voice lookup (for IDOR-style verification before delete). */
async function fetchVoiceFromProvider(
  provider: AudioProviderId,
  apiKey: string,
  voiceId: string
): Promise<{ name: string } | { errorResponse: ErrorResponse }> {
  if (provider === 'elevenlabs') {
    const result = await getElevenLabsVoice(apiKey, voiceId);
    if ('errorResponse' in result) {
      return result;
    }
    return { name: result.voice.name };
  }
  // mistral
  const result: { voice: MistralCloned } | { errorResponse: ErrorResponse } = await getMistralVoice(
    apiKey,
    voiceId
  );
  if ('errorResponse' in result) {
    return result;
  }
  return { name: result.voice.name };
}

// ===== Handlers ============================================================

/** GET / — list tzurot-prefixed voices across all providers the user has keys for. */
async function listVoicesImpl(
  prisma: PrismaClient,
  req: AuthenticatedRequest,
  res: ExpressResponse
): Promise<void> {
  const discordUserId = req.userId;

  const keysResult = await resolveAudioProviderKeys(prisma, discordUserId);
  if ('errorResponse' in keysResult) {
    sendError(res, keysResult.errorResponse);
    return;
  }

  if (keysResult.keys.size === 0) {
    sendError(
      res,
      ErrorResponses.notFound(
        'audio provider API key. Set one with /settings apikey set (ElevenLabs or Mistral)'
      )
    );
    return;
  }

  const { voices, totalVoicesByProvider, warnings } = await fetchAllTzurotVoices(keysResult.keys);
  const totalVoices = Array.from(totalVoicesByProvider.values()).reduce((a, b) => a + b, 0);

  logger.info(
    {
      discordUserId,
      tzurotCount: voices.length,
      totalVoices,
      providers: [...keysResult.keys.keys()],
      warningCount: warnings.length,
    },
    'Listed cloned voices across providers'
  );

  // Omit `warnings` field entirely when empty — keeps the success response
  // shape clean and lets bot-client treat its presence as the signal to
  // render. Mirror the contract on the bot-client side: optional field.
  sendCustomSuccess(res, {
    voices,
    totalVoices,
    tzurotCount: voices.length,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

/** DELETE /:provider/:voiceId — delete a single tzurot-prefixed voice from a specific provider. */
async function deleteVoiceImpl(
  prisma: PrismaClient,
  req: AuthenticatedRequest,
  res: ExpressResponse
): Promise<void> {
  const discordUserId = req.userId;
  // ParamsDictionary widening: route params are always string at runtime
  const provider = req.params.provider as string;
  const voiceId = req.params.voiceId as string;

  // `AudioProviderId` is intentionally narrower than `TtsProviderId` — it
  // excludes `self-hosted` because users don't manage voices in a self-hosted
  // account (no per-user voice slate to clone/delete). Only `'elevenlabs'`
  // and `'mistral'` pass this guard. Pairs with the exhaustive switch in
  // `deleteVoiceAtProvider`: adding a new BYOK provider only requires
  // updating `AudioProviderId` + its dispatch case.
  if (!isAudioProviderId(provider)) {
    sendError(res, ErrorResponses.validationError(`Unknown provider: ${provider}`));
    return;
  }
  if (!VOICE_ID_RE.test(voiceId)) {
    sendError(res, ErrorResponses.validationError('Invalid voice ID format'));
    return;
  }

  const audioProvider = provider;

  const keysResult = await resolveAudioProviderKeys(prisma, discordUserId);
  if ('errorResponse' in keysResult) {
    sendError(res, keysResult.errorResponse);
    return;
  }

  const apiKey = keysResult.keys.get(audioProvider);
  if (apiKey === undefined) {
    sendError(
      res,
      ErrorResponses.notFound(`${audioProvider} API key. Set one with /settings apikey set`)
    );
    return;
  }

  // IDOR guard: fetch the voice and verify it has the tzurot- prefix before deleting.
  const voiceResult = await fetchVoiceFromProvider(audioProvider, apiKey, voiceId);
  if ('errorResponse' in voiceResult) {
    sendError(res, voiceResult.errorResponse);
    return;
  }

  const parsedName = parseTtsVoiceName(voiceResult.name);
  if (parsedName === null) {
    sendError(res, ErrorResponses.notFound('Tzurot-cloned voice'));
    return;
  }

  const deleteResponse = await deleteVoiceAtProvider(audioProvider, apiKey, voiceId);

  if (!deleteResponse.ok) {
    logger.error(
      {
        discordUserId,
        provider: audioProvider,
        voiceId,
        status: deleteResponse.status,
        statusText: deleteResponse.statusText,
      },
      'Failed to delete voice from provider'
    );
    sendError(res, ErrorResponses.internalError('Failed to delete voice'));
    return;
  }

  logger.info(
    { discordUserId, provider: audioProvider, voiceId, voiceName: voiceResult.name },
    'Deleted voice'
  );

  sendCustomSuccess(res, {
    deleted: true,
    provider: audioProvider,
    voiceId,
    name: voiceResult.name,
    slug: parsedName.slug,
  });
}

/**
 * POST /clear — delete ALL tzurot-prefixed voices across all configured providers.
 *
 * Always returns 200 OK, even on partial failure. Callers must inspect the
 * response body: `{ deleted, total, alreadyGone?, errors? }`. When `errors`
 * is present, some deletions failed but others succeeded. `alreadyGone`
 * counts voices that 404'd at the provider (deleted concurrently or stale
 * listing entries) — the purge goal is met for them, but they were not
 * deleted by this run.
 */
async function clearVoicesImpl(
  prisma: PrismaClient,
  req: AuthenticatedRequest,
  res: ExpressResponse
): Promise<void> {
  const discordUserId = req.userId;

  const keysResult = await resolveAudioProviderKeys(prisma, discordUserId);
  if ('errorResponse' in keysResult) {
    sendError(res, keysResult.errorResponse);
    return;
  }

  if (keysResult.keys.size === 0) {
    sendError(
      res,
      ErrorResponses.notFound(
        'audio provider API key. Set one with /settings apikey set (ElevenLabs or Mistral)'
      )
    );
    return;
  }

  const { voices } = await fetchAllTzurotVoices(keysResult.keys);

  if (voices.length === 0) {
    sendCustomSuccess(res, { deleted: 0, total: 0, message: 'No Tzurot voices to clear' });
    return;
  }

  const { deleted, alreadyGone, errors } = await deleteVoicesInBatches(voices, keysResult.keys);

  logger.info(
    { discordUserId, deleted, alreadyGone, total: voices.length, errors: errors.length },
    'Cleared cloned voices across providers'
  );

  sendCustomSuccess(res, {
    deleted,
    total: voices.length,
    alreadyGone: alreadyGone > 0 ? alreadyGone : undefined,
    errors: errors.length > 0 ? errors : undefined,
  });
}

// ===== Handler factories ===================================================

/** GET /api/user/voices — list cloned voices across configured providers */
export const handleListVoices = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: AuthenticatedRequest, res: ExpressResponse) => {
    await listVoicesImpl(prisma, req, res);
  });
};

/** GET /api/user/voices/models — list available voice models per provider */
export const handleListVoiceModels = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: AuthenticatedRequest, res: ExpressResponse) => {
    await listModelsImpl(prisma, req, res);
  });
};

/** POST /api/user/voices/clear — delete all tzurot-prefixed voices */
export const handleClearVoices = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: AuthenticatedRequest, res: ExpressResponse) => {
    await clearVoicesImpl(prisma, req, res);
  });
};

/** DELETE /api/user/voices/:provider/:voiceId — delete a single voice */
export const handleDeleteVoice = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: AuthenticatedRequest, res: ExpressResponse) => {
    await deleteVoiceImpl(prisma, req, res);
  });
};
