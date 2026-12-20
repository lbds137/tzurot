/**
 * Shapes Import Helper Functions
 *
 * Personality creation and avatar download extracted from ShapesImportJob
 * to keep the main job file within line limits.
 */

import { type PrismaClient, type Prisma } from '@tzurot/common-types/services/prisma';
import { type ShapesIncPersonalityConfig } from '@tzurot/common-types/types/shapes-import';
import { isTimeoutError } from '@tzurot/common-types/utils/errors';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { toNullableJsonInput } from '@tzurot/common-types/utils/prismaJsonInput';
import {
  mapShapesConfigToPersonality,
  type MappedPersonalityData,
} from '../services/shapes/ShapesPersonalityMapper.js';
import { stampCardSourceHash } from '@tzurot/common-types/services/cardSourceHash';
import { AttachmentTooLargeError } from '../utils/attachmentFetch.js';
import { validateExternalImageUrl, fetchExternalImageBytes } from '../utils/safeExternalFetch.js';
import { optimizeAvatarBuffer } from '../utils/avatarImageProcessor.js';

const logger = createLogger('ShapesImportJob');

/** Max avatar size (10MB — matches Discord's limit) */
const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

/** Avatar download timeout in ms (matches ShapesDataFetcher.REQUEST_TIMEOUT_MS) */
const AVATAR_TIMEOUT_MS = 30_000;

export async function createFullPersonality(
  prisma: PrismaClient,
  config: ShapesIncPersonalityConfig,
  slug: string,
  ownerId: string
): Promise<{ personalityId: string; slug: string }> {
  const mapped = mapShapesConfigToPersonality(config, slug);

  await upsertSystemPrompt(prisma, mapped.systemPrompt);
  await upsertPersonality(prisma, mapped, ownerId);
  await upsertLlmConfig(prisma, mapped.llmConfig, ownerId);

  // Link as default config for this personality
  await prisma.personalityDefaultConfig.upsert({
    where: { personalityId: mapped.personality.id },
    create: { personalityId: mapped.personality.id, llmConfigId: mapped.llmConfig.id },
    update: { llmConfigId: mapped.llmConfig.id },
  });

  // Record ownership in PersonalityOwner table (supplements ownerId on personality record)
  await prisma.personalityOwner.upsert({
    where: { personalityId_userId: { personalityId: mapped.personality.id, userId: ownerId } },
    create: { personalityId: mapped.personality.id, userId: ownerId, role: 'owner' },
    update: {},
  });

  logger.info(
    { personalityId: mapped.personality.id, slug: mapped.personality.slug },
    'Created/updated personality with LLM config'
  );

  return { personalityId: mapped.personality.id, slug: mapped.personality.slug };
}

async function upsertSystemPrompt(
  prisma: PrismaClient,
  sp: MappedPersonalityData['systemPrompt']
): Promise<void> {
  await prisma.systemPrompt.upsert({
    where: { id: sp.id },
    create: { id: sp.id, name: sp.name, content: sp.content },
    update: { content: sp.content },
  });
}

async function upsertPersonality(
  prisma: PrismaClient,
  mapped: MappedPersonalityData,
  ownerId: string
): Promise<void> {
  const customFieldsJson = toNullableJsonInput(mapped.personality.customFields);
  // Transaction-scoped like the four api-gateway write paths, and for a sharper
  // reason on the UPDATE branch: a re-import that crashed between the two
  // statements would leave the row carrying its PREVIOUS card hash rather than
  // null, and the sweep's stamping pass only heals nulls — so that row would
  // look current forever while describing an older card.
  await prisma.$transaction(async tx => {
    const row = await tx.personality.upsert({
      where: { slug: mapped.personality.slug },
      create: {
        ...mapped.personality,
        customFields: customFieldsJson,
        ownerId,
        systemPromptId: mapped.systemPrompt.id,
      },
      update: {
        characterInfo: mapped.personality.characterInfo,
        personalityTraits: mapped.personality.personalityTraits,
        personalityTone: mapped.personality.personalityTone,
        personalityAge: mapped.personality.personalityAge,
        personalityAppearance: mapped.personality.personalityAppearance,
        personalityLikes: mapped.personality.personalityLikes,
        personalityDislikes: mapped.personality.personalityDislikes,
        conversationalGoals: mapped.personality.conversationalGoals,
        conversationalExamples: mapped.personality.conversationalExamples,
        errorMessage: mapped.personality.errorMessage,
        birthMonth: mapped.personality.birthMonth,
        birthDay: mapped.personality.birthDay,
        birthYear: mapped.personality.birthYear,
        customFields: customFieldsJson,
        systemPromptId: mapped.systemPrompt.id,
      },
    });
    // An import writes a whole card, so it is a card write like any other and
    // must stamp. Missing it would leave every imported character's blurb
    // pinned to whatever the card was at its FIRST import, silently, since the
    // sweep would see the two hashes agree.
    await stampCardSourceHash(tx, row.id, row);
  });
}

async function upsertLlmConfig(
  prisma: PrismaClient,
  llm: MappedPersonalityData['llmConfig'],
  ownerId: string
): Promise<void> {
  const advancedParamsJson = llm.advancedParameters as Prisma.InputJsonValue;
  await prisma.llmConfig.upsert({
    where: { id: llm.id },
    create: {
      id: llm.id,
      name: llm.name,
      description: llm.description,
      model: llm.model,
      provider: llm.provider,
      advancedParameters: advancedParamsJson,
      contextWindowTokens: llm.contextWindowTokens,
      ownerId,
      isGlobal: false,
      // isDefault omitted — schema @default(false) fills it. Default-ness lives
      // on the AdminSettings pointers (S3); the column was dropped in the retirement.
    },
    update: {
      model: llm.model,
      advancedParameters: advancedParamsJson,
    },
  });
}

export async function downloadAndStoreAvatar(
  prisma: PrismaClient,
  personalityId: string,
  avatarUrl: string
): Promise<boolean> {
  try {
    const validatedUrl = validateExternalImageUrl(avatarUrl);
    const rawBuffer = await fetchExternalImageBytes(validatedUrl, {
      maxBytes: MAX_AVATAR_BYTES,
      timeoutMs: AVATAR_TIMEOUT_MS,
      allowOctetStream: true,
    });
    const processedBuffer = await optimizeAvatarBuffer(rawBuffer);

    await prisma.personality.update({
      where: { id: personalityId },
      data: { avatarData: Buffer.from(processedBuffer) },
    });

    logger.info(
      { personalityId, sizeBytes: processedBuffer.length },
      'Avatar downloaded and stored'
    );
    return true;
  } catch (error) {
    // Non-fatal — personality is usable without an avatar
    if ((error instanceof Error && error.name === 'AbortError') || isTimeoutError(error)) {
      logger.warn(
        { personalityId, timeoutMs: AVATAR_TIMEOUT_MS },
        'Avatar download timed out — skipping'
      );
    } else if (error instanceof AttachmentTooLargeError) {
      logger.warn(
        { personalityId, sizeBytes: error.size, maxBytes: error.limit },
        'Avatar exceeds size limit — skipping'
      );
    } else {
      logger.warn({ err: error, personalityId }, 'Avatar download failed — skipping');
    }
    return false;
  }
}
