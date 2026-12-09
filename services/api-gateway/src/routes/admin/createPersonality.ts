/**
 * POST /api/admin/personality
 * Create a new AI personality
 */

import { type RequestHandler, type Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import {
  AdminPersonalityResponseSchema,
  PersonalityCreateSchema,
  type PersonalityCreateInput,
} from '@tzurot/common-types/schemas/api/personality';
import { type Prisma } from '@tzurot/common-types/services/prisma';
import { generatePersonalityUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { toNullableJsonInput } from '@tzurot/common-types/utils/prismaJsonInput';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { tryInvalidateCache } from '../../utils/configOverrideHelpers.js';
import { sendError, sendContractSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { processAvatarData } from '../../utils/avatarProcessor.js';
import { processVoiceReferenceData } from '../../utils/voiceReferenceProcessor.js';
import type { AuthenticatedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';
import { stampCardSourceHash } from '@tzurot/common-types/services/cardSourceHash';

const logger = createLogger('admin-create-personality');

interface PersonalityCreateData {
  validated: PersonalityCreateInput;
  ownerId: string;
  systemPromptId: string | null;
  avatarBuffer: Buffer | undefined;
  voiceReferenceBuffer: Buffer | undefined;
  voiceReferenceMimeType: string | undefined;
}

/**
 * Build the personality create data object from validated schema input
 */
function buildPersonalityCreateData(
  data: PersonalityCreateData
): Prisma.PersonalityUncheckedCreateInput {
  const { validated, ownerId, systemPromptId, avatarBuffer, voiceReferenceBuffer } = data;

  return {
    id: generatePersonalityUuid(validated.slug),
    name: validated.name,
    slug: validated.slug,
    displayName: validated.displayName ?? null,
    characterInfo: validated.characterInfo,
    personalityTraits: validated.personalityTraits,
    personalityTone: validated.personalityTone ?? null,
    personalityAge: validated.personalityAge ?? null,
    personalityAppearance: validated.personalityAppearance ?? null,
    personalityLikes: validated.personalityLikes ?? null,
    personalityDislikes: validated.personalityDislikes ?? null,
    conversationalGoals: validated.conversationalGoals ?? null,
    conversationalExamples: validated.conversationalExamples ?? null,
    errorMessage: validated.errorMessage ?? null,
    isPublic: validated.isPublic ?? false,
    // Already normalized/deduped/capped by PersonalityTagsInputSchema.
    tags: validated.tags ?? [],
    systemPromptId,
    ownerId,
    customFields: toNullableJsonInput(validated.customFields),
    avatarData: avatarBuffer !== undefined ? new Uint8Array(avatarBuffer) : null,
    voiceReferenceData:
      voiceReferenceBuffer !== undefined ? new Uint8Array(voiceReferenceBuffer) : null,
    voiceReferenceType: data.voiceReferenceMimeType ?? null,
    // Auto-enable voice when a reference is provided, mirroring the user
    // create route — a stored reference with voice off is a silent no-op.
    voiceEnabled: voiceReferenceBuffer !== undefined,
    imageEnabled: false,
  };
}

export const handleCreateGlobalPersonality = (deps: RouteDeps): RequestHandler => {
  const { prisma, cacheInvalidationService } = deps;
  return asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const discordUserId = req.userId;

    // Validate request body with Zod schema
    const parseResult = PersonalityCreateSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendZodError(res, parseResult.error);
    }
    const validated = parseResult.data;
    const { slug } = validated;

    // Get admin user's internal ID for ownership
    const adminUser = await prisma.user.findUnique({
      // eslint-disable-next-line no-restricted-syntax -- Admin owner lookup: route is behind requireOwnerAuth, not requireProvisionedUser, so provisionedUserId is not attached; the Discord ID comes from the X-User-Id header and the internal UUID is needed to populate Personality.ownerId
      where: { discordId: discordUserId },
      select: { id: true },
    });

    if (adminUser === null) {
      logger.warn({ discordUserId }, 'Admin user not found in database');
      return sendError(res, ErrorResponses.forbidden('Admin user not found in database'));
    }

    // Check if personality already exists
    const existing = await prisma.personality.findUnique({ where: { slug } });
    if (existing !== null) {
      return sendError(
        res,
        ErrorResponses.conflict(`A personality with slug '${slug}' already exists`)
      );
    }

    // Process avatar if provided
    const avatarResult = await processAvatarData(validated.avatarData, slug);
    if (avatarResult !== null && !avatarResult.ok) {
      return sendError(res, avatarResult.error);
    }

    // Process voice reference if provided
    const voiceRefResult = processVoiceReferenceData(validated.voiceReferenceData, slug);
    if (voiceRefResult !== null && !voiceRefResult.ok) {
      return sendError(res, voiceRefResult.error);
    }

    // Find default system prompt
    const defaultSystemPrompt = await prisma.systemPrompt.findFirst({
      where: { isDefault: true },
      select: { id: true },
    });

    // Create personality in database
    const createData = buildPersonalityCreateData({
      validated,
      ownerId: adminUser.id,
      systemPromptId: defaultSystemPrompt?.id ?? null,
      avatarBuffer: avatarResult?.ok === true ? avatarResult.buffer : undefined,
      voiceReferenceBuffer: voiceRefResult?.ok === true ? voiceRefResult.buffer : undefined,
      voiceReferenceMimeType: voiceRefResult?.ok === true ? voiceRefResult.mimeType : undefined,
    });
    const personality = await prisma.$transaction(async tx => {
      const row = await tx.personality.create({ data: createData });
      await stampCardSourceHash(tx, row.id, row);
      return row;
    });

    logger.info({ slug, personalityId: personality.id }, 'Created personality');

    // Post-creation tasks.
    // Note: personality_default_configs is intentionally NOT populated here.
    // New personalities cascade to the current global default at request time
    // (see PersonalityService.loadPersonality → loadGlobalDefaultConfig). A
    // per-personality preset pin is an opt-in override, not a creation-time
    // snapshot — see the "Preset cascade standardization" backlog epic.
    // Every create invalidates, public or private, matching the user create
    // route: bot-client negative-caches lookup misses for 60s, so a skipped
    // invalidation hides the new character for that window — from other users
    // when public, and from the creator's own lookups either way. Failure to
    // invalidate is logged and does not fail the create.
    await tryInvalidateCache(
      cacheInvalidationService === undefined
        ? undefined
        : async () => {
            await cacheInvalidationService.invalidateAll();
            logger.info(
              { personalityId: personality.id },
              'Invalidated personality cache after create'
            );
          },
      { personalityId: personality.id }
    );

    // Schema argument pins the payload to the declared admin contract at
    // compile time (the slim admin envelope, not the full user-route detail).
    sendContractSuccess(
      res,
      AdminPersonalityResponseSchema,
      {
        success: true,
        personality: {
          id: personality.id,
          name: personality.name,
          slug: personality.slug,
          displayName: personality.displayName,
          hasAvatar: avatarResult?.ok === true,
        },
        timestamp: new Date().toISOString(),
      },
      StatusCodes.CREATED
    );
  });
};
