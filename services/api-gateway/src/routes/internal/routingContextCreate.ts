/**
 * POST /api/internal/v1/routing-context
 *
 * Hot-path routing read: resolves the per-(user, personality) routing facts a
 * Discord message needs BEFORE its AI job is dispatched — internal user UUID,
 * active persona (override → default cascade), persona display name, user
 * timezone, and the STM context-epoch. Provisions the user + default persona on
 * first contact (idempotent upsert keyed on discordId).
 *
 * Consolidated into one endpoint because the reads are sequentially dependent
 * (UUID → cascade → epoch); per-read routes would cost ~4 serialized HTTP hops
 * on the single most latency-sensitive path in the system. The persona cascade
 * runs here, where Prisma is legal, instead of being reimplemented in
 * bot-client. The orchestration lives in `resolveRoutingContext` (identity)
 * so it is unit-tested independently of HTTP.
 *
 * The response also carries `turnMode`, the user's privacy mode read from the
 * session store here so one value can travel with the turn. When the store
 * cannot be read the route answers 503 rather than omit or guess a mode.
 *
 * **Authentication**: `X-Service-Auth` enforcement happens upstream via the
 * global `requireServiceAuth()` on `/internal/*` in api-gateway's index.
 */

import { type Response, type RequestHandler } from 'express';
import {
  RoutingContextRequestSchema,
  RoutingContextResponseSchema,
  type RoutingContextResponse,
} from '@tzurot/common-types/schemas/api/internal';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getOrCreatePersonaResolver, resolveRoutingContext } from '@tzurot/identity';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendContractSuccess, sendError } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { getOrCreateUserService } from '../../services/AuthMiddleware.js';
import {
  resolveTurnModeWithEnded,
  TurnModeUnavailableError,
} from '../../services/turnModeResolver.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('internal-routing-context');

/** POST /api/internal/v1/routing-context — hot-path routing-fact resolution. */
export const handleRoutingContextCreate = (deps: RouteDeps): RequestHandler => {
  // Shared per-PrismaClient UserService (registry-wide cache + invalidation).
  // PersonaResolver is the same shared, per-PrismaClient instance the
  // gateway's persona cache-invalidation subscription evicts — a private
  // instance here would keep serving stale personas after invalidation.
  const userService = getOrCreateUserService(deps.prisma);
  const personaResolver = getOrCreatePersonaResolver(deps.prisma);

  return asyncHandler(async (req, res: Response) => {
    const parseResult = RoutingContextRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }

    const result = await resolveRoutingContext(
      { userService, personaResolver, prisma: deps.prisma },
      parseResult.data
    );

    if (result === null) {
      // Provisioning refused (bot author, or a malformed id past the schema).
      // bot-client filters bots before dispatch and the request schema
      // validates id shape, so this is a defensive guard, not an expected path.
      sendError(
        res,
        ErrorResponses.validationError('Cannot resolve routing context: provisioning refused')
      );
      return;
    }

    const unavailable = (): void => {
      sendError(res, ErrorResponses.serviceUnavailable('Privacy mode is temporarily unavailable'));
    };
    if (deps.redis === undefined) {
      logger.error({ userId: result.userId }, 'No Redis client, cannot resolve turn mode');
      unavailable();
      return;
    }

    // A caller that already holds a mode still pays this read and fails with it:
    // accepted, because one endpoint answering one shape is simpler.
    let resolvedMode: Awaited<ReturnType<typeof resolveTurnModeWithEnded>>;
    try {
      // Sessions are keyed on the Discord id, not the internal user UUID
      resolvedMode = await resolveTurnModeWithEnded(
        deps.redis,
        parseResult.data.discordId,
        parseResult.data.personalityId
      );
    } catch (error) {
      if (!(error instanceof TurnModeUnavailableError)) {
        throw error;
      }
      unavailable();
      return;
    }

    logger.debug(
      { userId: result.userId, personaId: result.personaId },
      'Routing context resolved'
    );
    sendContractSuccess(res, RoutingContextResponseSchema, {
      ...result,
      turnMode: resolvedMode.turnMode,
      ...(resolvedMode.endedMode !== undefined && { endedMode: resolvedMode.endedMode }),
    } satisfies RoutingContextResponse);
  });
};
