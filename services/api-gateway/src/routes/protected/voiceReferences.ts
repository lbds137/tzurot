/**
 * Voice Reference Routes
 *
 * Serves personality voice reference audio from database, and the version of
 * that audio. Mounted behind `requireServiceAuth()` in `index.ts` — sole
 * consumer is ai-worker's `voiceReferenceHelper` for BYOK cloning +
 * self-hosted voice-engine registration, both server-to-server within
 * Railway's internal network.
 *
 * ACCESS POSTURE: service-auth-required. Slugs are predictable, so an
 * anonymous endpoint would let an attacker enumerate the voice-clone
 * library by brute-forcing slug names. No client-side consumer exists —
 * voice-engine fetches audio inline via TTS request bodies from ai-worker;
 * it never hits this route directly.
 *
 * CACHE NOTE: responses send `Cache-Control: no-store` because the sole
 * consumer is a server-to-server fetch with no HTTP cache layer between
 * ai-worker and api-gateway within Railway's internal network. ai-worker reads
 * `/:slug/version` on each synthesis and keys its voice caches by the result,
 * so a replaced sample does not wait for those caches to expire. Setting
 * `no-store` also keeps the response from being cached by any future caching
 * proxy that might be inserted into the path without `Vary: X-Service-Auth`.
 */

import { Router, type Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { VOICE_REFERENCE_LIMITS } from '@tzurot/common-types/constants/media';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { VOICE_VERSION_LENGTH } from '@tzurot/common-types/utils/ttsVoiceKey';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { validateSlug } from '../../utils/validators.js';

const logger = createLogger('api-gateway');

/** Send the 400 for a malformed slug. Returns whether the slug was valid. */
function requireValidSlug(res: Response, slug: string): boolean {
  const slugValidation = validateSlug(slug);
  if (!slugValidation.valid) {
    res.status(StatusCodes.BAD_REQUEST).json(slugValidation.error);
    return false;
  }
  return true;
}

function sendVoiceReferenceNotFound(res: Response): void {
  res.status(StatusCodes.NOT_FOUND).json(ErrorResponses.notFound('Voice reference'));
}

function sendRetrievalFailure(res: Response, slug: string, error: unknown): void {
  logger.error({ err: error, slug }, 'Error serving voice reference');
  const errorResponse = ErrorResponses.internalError('Failed to retrieve voice reference');
  res.status(StatusCodes.INTERNAL_SERVER_ERROR).json(errorResponse);
}

/**
 * Create voice reference serving router
 * @param prisma - Prisma client for DB access
 */
export function createVoiceReferenceRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get('/:slug', (req, res) => {
    void (async () => {
      const { slug } = req.params;

      if (!requireValidSlug(res, slug)) {
        return;
      }

      try {
        const personality = await prisma.personality.findUnique({
          where: { slug },
          select: { voiceReferenceData: true, voiceReferenceType: true },
        });

        if (!personality?.voiceReferenceData) {
          sendVoiceReferenceNotFound(res);
          return;
        }

        // Prisma returns Bytes fields as Buffer — no wrapping needed
        const buffer = personality.voiceReferenceData;
        // Defense-in-depth: validate stored MIME type against allowed list
        const storedType = personality.voiceReferenceType ?? '';
        let contentType: string;
        if (VOICE_REFERENCE_LIMITS.ALLOWED_TYPES.includes(storedType)) {
          contentType = storedType;
        } else {
          logger.warn({ slug, storedType }, 'Invalid stored MIME type, falling back to audio/wav');
          contentType = 'audio/wav';
        }

        res.set('Content-Type', contentType);
        res.set('Content-Length', String(buffer.length));
        res.set('Cache-Control', 'no-store');
        res.send(buffer);
      } catch (error) {
        sendRetrievalFailure(res, slug, error);
      }
    })();
  });

  router.get('/:slug/version', (req, res) => {
    void (async () => {
      const { slug } = req.params;

      if (!requireValidSlug(res, slug)) {
        return;
      }

      try {
        // Hashed in Postgres so the audio is not transferred. Must agree with
        // `computeVoiceVersion`, pinned by voiceReferences.component.test.ts.
        const rows = await prisma.$queryRaw<{ version: string | null }[]>`
          SELECT left(encode(sha256(voice_reference_data), 'hex'), ${VOICE_VERSION_LENGTH}::int) AS version
          FROM personalities
          WHERE slug = ${slug}
        `;
        const version = rows[0]?.version ?? null;

        if (version === null) {
          sendVoiceReferenceNotFound(res);
          return;
        }

        res.set('Cache-Control', 'no-store');
        res.json({ version });
      } catch (error) {
        sendRetrievalFailure(res, slug, error);
      }
    })();
  });

  return router;
}
