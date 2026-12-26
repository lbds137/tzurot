/**
 * One-time preset-change notice detection and write helpers.
 *
 * Called inside `LlmConfigService.update`'s transaction when an edit touches
 * `model`, `provider`, or `isGlobal` so every person who picked the preset
 * (excluding the editor) receives a single notice on their next reply.
 */

import { type PresetNoticeKind } from '@tzurot/common-types/constants/footerVocabulary';
import { type LlmConfigUpdateInput } from '@tzurot/common-types/schemas/api/llm-config';
import { type Prisma } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('presetChangeNotices');

/** Per-surface query cap when enumerating users who picked a preset. */
export const PICKER_QUERY_LIMIT = 500;

/** Pre-update fields read to decide whether an edit warrants a notice. */
export interface PresetChangeSnapshot {
  model: string;
  provider: string;
  isGlobal: boolean;
}

/** Input for recording preset-change notices inside a transaction. */
export interface RecordPresetChangeInput {
  llmConfigId: string;
  presetName: string;
  changeKind: PresetNoticeKind;
  editorDiscordId: string;
}

/**
 * Classify whether an update patch warrants a preset-change notice.
 *
 * Un-sharing (`isGlobal`: true → false) takes precedence over a simultaneous
 * model or provider change. Sharing (false → true) and edits to non-model
 * fields return `null`.
 */
export function detectPresetChange(
  before: PresetChangeSnapshot,
  patch: Partial<LlmConfigUpdateInput>
): PresetNoticeKind | null {
  if (patch.isGlobal === false && before.isGlobal) {
    return 'unshared';
  }
  const modelChanged = patch.model !== undefined && patch.model.trim() !== before.model;
  const providerChanged = patch.provider !== undefined && patch.provider !== before.provider;
  if (modelChanged || providerChanged) {
    return 'updated';
  }
  return null;
}

/**
 * Find distinct internal user IDs across all six pick surfaces for a preset.
 * Admin defaults and plain preset ownership are deliberately excluded.
 */
export async function findPresetPickerIds(
  tx: Prisma.TransactionClient,
  llmConfigId: string
): Promise<string[]> {
  const [
    userDefaultLlm,
    userDefaultVision,
    userPersonalityLlm,
    userPersonalityVision,
    personalityDefault,
    personalityVisionDefault,
  ] = await Promise.all([
    tx.user.findMany({
      where: { defaultLlmConfigId: llmConfigId },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: PICKER_QUERY_LIMIT,
    }),
    tx.user.findMany({
      where: { defaultVisionConfigId: llmConfigId },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: PICKER_QUERY_LIMIT,
    }),
    tx.userPersonalityConfig.findMany({
      where: { llmConfigId },
      select: { userId: true },
      orderBy: { id: 'asc' },
      take: PICKER_QUERY_LIMIT,
    }),
    tx.userPersonalityConfig.findMany({
      where: { visionConfigId: llmConfigId },
      select: { userId: true },
      orderBy: { id: 'asc' },
      take: PICKER_QUERY_LIMIT,
    }),
    tx.personalityDefaultConfig.findMany({
      where: { llmConfigId },
      select: { personality: { select: { ownerId: true } } },
      orderBy: { personalityId: 'asc' },
      take: PICKER_QUERY_LIMIT,
    }),
    tx.personalityVisionDefaultConfig.findMany({
      where: { llmConfigId },
      select: { personality: { select: { ownerId: true } } },
      orderBy: { personalityId: 'asc' },
      take: PICKER_QUERY_LIMIT,
    }),
  ]);

  const surfaces: readonly { name: string; ids: string[] }[] = [
    { name: 'userDefaultLlm', ids: userDefaultLlm.map(row => row.id) },
    { name: 'userDefaultVision', ids: userDefaultVision.map(row => row.id) },
    { name: 'userPersonalityLlm', ids: userPersonalityLlm.map(row => row.userId) },
    { name: 'userPersonalityVision', ids: userPersonalityVision.map(row => row.userId) },
    { name: 'personalityDefault', ids: personalityDefault.map(row => row.personality.ownerId) },
    {
      name: 'personalityVisionDefault',
      ids: personalityVisionDefault.map(row => row.personality.ownerId),
    },
  ];

  const distinct = new Set<string>();
  for (const surface of surfaces) {
    if (surface.ids.length === PICKER_QUERY_LIMIT) {
      logger.warn(
        { llmConfigId, surface: surface.name, count: surface.ids.length },
        'Preset picker query hit take limit'
      );
    }
    for (const id of surface.ids) {
      distinct.add(id);
    }
  }
  return [...distinct];
}

/**
 * Record one pending notice per non-editor picker, replacing any prior pending
 * notice of the same `(llmConfigId, changeKind)` for each recipient.
 */
export async function recordPresetChange(
  tx: Prisma.TransactionClient,
  input: RecordPresetChangeInput
): Promise<void> {
  const { llmConfigId, presetName, changeKind, editorDiscordId } = input;
  const editor = await tx.user.findUnique({
    where: { discordId: editorDiscordId },
    select: { id: true },
  });
  if (editor === null) {
    logger.warn(
      { llmConfigId, editorDiscordId },
      'Preset editor not found; excluding no picker from change notices'
    );
  }

  const pickerIds = await findPresetPickerIds(tx, llmConfigId);
  const recipients = editor === null ? pickerIds : pickerIds.filter(id => id !== editor.id);
  if (recipients.length === 0) {
    return;
  }

  await tx.presetChangeNotice.deleteMany({
    where: {
      userId: { in: recipients },
      llmConfigId,
      changeKind,
    },
  });

  await tx.presetChangeNotice.createMany({
    data: recipients.map(userId => ({
      userId,
      llmConfigId,
      presetName,
      changeKind,
    })),
  });
}
