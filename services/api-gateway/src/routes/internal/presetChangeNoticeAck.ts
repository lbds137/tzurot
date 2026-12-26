/**
 * POST /api/internal/preset-change-notices/ack
 *
 * Service-only endpoint. Deletes exactly the preset-change notice rows named in
 * the body. An id with no row is not an error: it just does not add to
 * `deleted`, so a caller can safely retry.
 *
 * Authentication: X-Service-Auth is enforced upstream by the global
 * requireServiceAuth() in api-gateway/src/index.ts, which gates every
 * /internal/* route. Requests without a valid service secret never reach here.
 */

import { type Response, type RequestHandler } from 'express';
import {
  PresetChangeNoticeAckRequestSchema,
  PresetChangeNoticeAckResponseSchema,
} from '@tzurot/common-types/schemas/api/internal';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendContractSuccess } from '../../utils/responseHelpers.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('internal-preset-change-notice-ack');

/** POST /api/internal/preset-change-notices/ack — delete the named notice rows. */
export const handleAckPresetChangeNotices = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req, res: Response) => {
    const parseResult = PresetChangeNoticeAckRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }
    const { ids } = parseResult.data;

    const { count } = await prisma.presetChangeNotice.deleteMany({
      where: { id: { in: ids } },
    });

    logger.debug({ requested: ids.length, deleted: count }, 'Acked preset-change notices');
    sendContractSuccess(res, PresetChangeNoticeAckResponseSchema, { deleted: count });
  });
};
