/**
 * LLM config delete usage
 *
 * Answers "what would deleting this preset clear?" for the delete confirmation
 * and for the delete route's default-slot guard. Booleans only: the owner of a
 * preset must not learn how many people use it.
 */

import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import type { LlmConfigDeleteUsageResponse } from '@tzurot/common-types/schemas/api/llm-config';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';

/** Human label for each AdminSettings default pointer, named in the delete-guard message. */
const DEFAULT_SLOT_LABELS = {
  globalDefaultLlmConfigId: 'global chat default',
  globalDefaultVisionConfigId: 'global vision default',
  freeDefaultLlmConfigId: 'free-tier chat default',
  freeDefaultVisionConfigId: 'free-tier vision default',
} as const;

/** Labels of the AdminSettings default slots this config currently occupies. */
export async function findOccupiedDefaultSlots(
  prisma: PrismaClient,
  configId: string
): Promise<string[]> {
  // Block deletion if this config occupies any global/free default slot on the
  // AdminSettings singleton. The FK is `onDelete: SetNull`, so a delete wouldn't
  // error — it would silently null the pointer and drop that default to the
  // hardcoded floor (e.g. breaking the guest free-tier LLM).
  const settings = await prisma.adminSettings.findUnique({
    where: { id: ADMIN_SETTINGS_SINGLETON_ID },
    select: {
      globalDefaultLlmConfigId: true,
      globalDefaultVisionConfigId: true,
      freeDefaultLlmConfigId: true,
      freeDefaultVisionConfigId: true,
    },
  });
  if (settings === null) {
    return [];
  }
  return (Object.keys(DEFAULT_SLOT_LABELS) as (keyof typeof DEFAULT_SLOT_LABELS)[])
    .filter(field => settings[field] === configId)
    .map(field => DEFAULT_SLOT_LABELS[field]);
}

/** The admin-facing 400 text for a config that occupies default slots. */
export function buildOccupiedSlotsMessage(configId: string, occupiedSlots: string[]): string {
  return `Cannot delete a config that is set as a global or free-tier default (config ${configId} occupies: ${occupiedSlots.join(', ')}). Point ${occupiedSlots.length === 1 ? 'that default' : 'those defaults'} at another config first.`;
}

/** The user-facing 400 text for a preset that occupies default slots: no config id, no counts. */
export function buildUserOccupiedSlotsMessage(occupiedSlots: string[]): string {
  return `Cannot delete a preset that is set as a global or free-tier default (${occupiedSlots.join(', ')}). Point ${occupiedSlots.length === 1 ? 'that default' : 'those defaults'} at another config first.`;
}

interface DeleteUsageOptions {
  configId: string;
  /** Internal User.id of the requesting user. */
  userId: string;
  /**
   * Whether per-character chat overrides and character chat defaults count.
   * Without it those two are reported false: such a preset is refused by the
   * delete itself, so nothing would be cleared.
   */
  includeChatOverrides: boolean;
}

/** Existence probe: a findFirst result is non-null when at least one row matches. */
function hasRow(query: Promise<unknown>): Promise<boolean> {
  return query.then(row => row !== null);
}

/** What deleting the preset would clear, from the requesting user's point of view. */
export async function getLlmConfigDeleteUsage(
  prisma: PrismaClient,
  { configId, userId, includeChatOverrides }: DeleteUsageOptions
): Promise<LlmConfigDeleteUsageResponse['usage']> {
  const chatProbe = (query: Promise<unknown>): Promise<boolean> =>
    includeChatOverrides ? hasRow(query) : Promise.resolve(false);

  const [
    ownDefaultChat,
    ownDefaultVision,
    otherUserDefault,
    ownCharacterVision,
    otherUserCharacterVision,
    characterVisionDefault,
    ownCharacterChat,
    otherUserCharacterChat,
    characterChatDefault,
  ] = await Promise.all([
    hasRow(
      prisma.user.findFirst({
        where: { id: userId, defaultLlmConfigId: configId },
        select: { id: true },
      })
    ),
    hasRow(
      prisma.user.findFirst({
        where: { id: userId, defaultVisionConfigId: configId },
        select: { id: true },
      })
    ),
    hasRow(
      prisma.user.findFirst({
        where: {
          id: { not: userId },
          OR: [{ defaultLlmConfigId: configId }, { defaultVisionConfigId: configId }],
        },
        select: { id: true },
      })
    ),
    hasRow(
      prisma.userPersonalityConfig.findFirst({
        where: { userId, visionConfigId: configId },
        select: { id: true },
      })
    ),
    hasRow(
      prisma.userPersonalityConfig.findFirst({
        where: { userId: { not: userId }, visionConfigId: configId },
        select: { id: true },
      })
    ),
    hasRow(
      prisma.personalityVisionDefaultConfig.findFirst({
        where: { llmConfigId: configId },
        select: { personalityId: true },
      })
    ),
    chatProbe(
      prisma.userPersonalityConfig.findFirst({
        where: { userId, llmConfigId: configId },
        select: { id: true },
      })
    ),
    chatProbe(
      prisma.userPersonalityConfig.findFirst({
        where: { userId: { not: userId }, llmConfigId: configId },
        select: { id: true },
      })
    ),
    chatProbe(
      prisma.personalityDefaultConfig.findFirst({
        where: { llmConfigId: configId },
        select: { personalityId: true },
      })
    ),
  ]);

  return {
    ownDefaultChat,
    ownDefaultVision,
    ownCharacterChat,
    ownCharacterVision,
    characterChatDefault,
    characterVisionDefault,
    otherPeople: otherUserDefault || otherUserCharacterVision || otherUserCharacterChat,
  };
}
