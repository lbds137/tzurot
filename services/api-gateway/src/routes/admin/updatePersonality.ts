/**
 * PATCH /api/admin/personality/:slug
 * Edit an existing AI personality
 */

import { type Request, type RequestHandler, type Response } from 'express';
import {
  AdminPersonalityResponseSchema,
  PersonalityUpdateSchema,
  type PersonalityUpdateInput,
} from '@tzurot/common-types/schemas/api/personality';
import { type Prisma } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { toNullableJsonInput } from '@tzurot/common-types/utils/prismaJsonInput';
import { type CacheInvalidationService } from '@tzurot/cache-invalidation';
import type { RouteDeps } from '../routeDeps.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendError, sendContractSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { getParam } from '../../utils/requestParams.js';
import { validateSlug } from '../../utils/validators.js';
import { processAvatarData } from '../../utils/avatarProcessor.js';
import { enqueueVoiceCleanup } from '../../utils/voiceCleanupQueue.js';
import { stampCardSourceHash } from '@tzurot/common-types/services/cardSourceHash';

const logger = createLogger('admin-update-personality');

// --- Helper Functions ---

function buildUpdateData(
  validated: PersonalityUpdateInput,
  processedAvatarData?: Buffer
): Record<string, unknown> {
  const updateData: Record<string, unknown> = {};
  const fields: (keyof Omit<PersonalityUpdateInput, 'avatarData' | 'customFields'>)[] = [
    'name',
    'slug',
    'characterInfo',
    'personalityTraits',
    'displayName',
    'personalityTone',
    'personalityAge',
    'personalityAppearance',
    'personalityLikes',
    'personalityDislikes',
    'conversationalGoals',
    'conversationalExamples',
    'errorMessage',
    'isPublic',
  ];

  for (const field of fields) {
    if (validated[field] !== undefined) {
      updateData[field] = validated[field];
    }
  }

  // Tags are handled outside the loop, mirroring the user update route: the
  // loop launders every value through `Record<string, unknown>`, so a list
  // column would get no compile-time protection inside it — the `satisfies`
  // pins the value to the Prisma column type. Already normalized/deduped/
  // capped by PersonalityTagsInputSchema. Absent = leave stored tags alone;
  // [] = clear them.
  if (validated.tags !== undefined) {
    updateData.tags = validated.tags satisfies Prisma.PersonalityUpdateInput['tags'];
  }

  if (validated.customFields !== undefined) {
    updateData.customFields = toNullableJsonInput(
      validated.customFields
    ) satisfies Prisma.PersonalityUpdateInput['customFields'];
  }
  if (processedAvatarData !== undefined) {
    updateData.avatarData = new Uint8Array(processedAvatarData);
  }

  return updateData;
}

/**
 * Invalidate cache after personality update.
 * - If visibility changed (or is now public), invalidate all caches
 * - Otherwise, just invalidate this specific personality
 */
async function invalidateCacheAfterUpdate(
  cacheInvalidationService: CacheInvalidationService | undefined,
  personalityId: string,
  wasPublic: boolean,
  isNowPublic: boolean
): Promise<void> {
  if (cacheInvalidationService === undefined) {
    return;
  }

  try {
    // If visibility changed or personality is public, invalidate all caches
    // so other users see the change (or stop seeing it)
    if (wasPublic !== isNowPublic || isNowPublic) {
      await cacheInvalidationService.invalidateAll();
      logger.info(
        { personalityId, wasPublic, isNowPublic },
        'Invalidated all personality caches after visibility-affecting update'
      );
    } else {
      // Private personality, visibility unchanged - just invalidate this one
      await cacheInvalidationService.invalidatePersonality(personalityId);
      logger.info({ personalityId }, 'Invalidated personality cache after private update');
    }
  } catch (error) {
    logger.warn({ err: error, personalityId }, 'Failed to invalidate personality cache');
  }
}

// --- Route Handler ---

export const handleUpdateGlobalPersonality = (deps: RouteDeps): RequestHandler => {
  const { prisma, cacheInvalidationService, aiQueue } = deps;
  return asyncHandler(async (req: Request, res: Response) => {
    const slug = getParam(req.params.slug);
    if (slug === undefined) {
      return sendError(res, ErrorResponses.validationError('slug is required'));
    }

    // Validate URL param slug format and reserved names
    const slugValidation = validateSlug(slug);
    if (!slugValidation.valid) {
      return sendError(res, slugValidation.error);
    }

    // Validate request body with Zod schema
    const parseResult = PersonalityUpdateSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendZodError(res, parseResult.error);
    }
    const validated = parseResult.data;

    // Check if personality exists and get current visibility state
    const existing = await prisma.personality.findUnique({
      where: { slug },
      select: { id: true, isPublic: true },
    });
    if (existing === null) {
      return sendError(res, ErrorResponses.notFound(`Personality with slug '${slug}'`));
    }

    // Check slug uniqueness if being changed
    if (validated.slug !== undefined && validated.slug !== slug) {
      const conflicting = await prisma.personality.findUnique({
        where: { slug: validated.slug },
        select: { id: true },
      });
      if (conflicting !== null) {
        return sendError(
          res,
          ErrorResponses.conflict(`A personality with slug '${validated.slug}' already exists`)
        );
      }
    }

    // Process avatar if provided
    const avatarResult = await processAvatarData(validated.avatarData, slug);
    if (avatarResult !== null && !avatarResult.ok) {
      return sendError(res, avatarResult.error);
    }

    // Build and execute update
    const updateData = buildUpdateData(
      validated,
      avatarResult?.ok === true ? avatarResult.buffer : undefined
    );
    // Stamped from the returned row, in the same transaction as the write it
    // describes — see the same pattern in the user-facing update route.
    const personality = await prisma.$transaction(async tx => {
      const row = await tx.personality.update({ where: { slug }, data: updateData });
      await stampCardSourceHash(tx, row.id, row);
      return row;
    });

    logger.info({ slug, personalityId: personality.id }, 'Updated personality');

    // Invalidate cache with visibility-aware logic
    const wasPublic = existing.isPublic;
    const isNowPublic = validated.isPublic ?? wasPublic;
    await invalidateCacheAfterUpdate(
      cacheInvalidationService,
      personality.id,
      wasPublic,
      isNowPublic
    );

    // A renamed slug leaves its stored voice copies behind under the old key.
    const slugChanged = validated.slug !== undefined && validated.slug !== slug;
    await enqueueVoiceCleanup(aiQueue, slugChanged ? [slug] : []);

    // Schema argument pins the payload to the declared admin contract at
    // compile time (the slim admin envelope, not the full user-route detail).
    sendContractSuccess(res, AdminPersonalityResponseSchema, {
      success: true,
      personality: {
        id: personality.id,
        name: personality.name,
        slug: personality.slug,
        displayName: personality.displayName,
        hasAvatar: personality.avatarData !== null,
      },
      timestamp: new Date().toISOString(),
    });
  });
};
