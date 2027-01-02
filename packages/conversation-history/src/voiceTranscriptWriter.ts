/**
 * Voice transcript writer for existing `conversation_history` rows.
 *
 * Manual re-transcriptions (via the "Transcribe Voice Message" context-menu
 * command) overwrite stored transcript text in place for every live user row
 * matching the target Discord message id, recompute `token_count`, merge
 * internal `message_metadata.voiceTranscription` server-side via Postgres
 * JSONB `||`, bump `updated_at = NOW()` for dev/prod LWW sync, and clear any
 * `persona_personality_digests` built from rows whose text changed.
 *
 * Never inserts new rows when no history row matches, and never overwrites an
 * existing transcript with an empty or whitespace-only result.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type SttTranscriptionMetadata } from '@tzurot/common-types/types/schemas/message';
import { neutralizeHeaderMarkers } from '@tzurot/common-types/utils/attachmentProvenance';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { neutralizeWrapperClosingTags } from '@tzurot/common-types/utils/promptSanitizer';
import { countTextTokens } from '@tzurot/common-types/utils/tokenCounter';
import { type RawCapableConversationHistoryClient } from './ConversationMessageMapper.js';
import { clearDigestsUsingRows } from './digestPending.js';
import { mergeMessageMetadata } from './messageMetadataMerge.js';
import { stripWhitespace } from './replyMemoryMatch.js';
import { findTriggerMessage, type TriggerMessageScope } from './triggerReferenceWriter.js';

const logger = createLogger('VoiceTranscriptWriter');

const VOICE_OPEN = '<voice_transcripts><transcript>';
const VOICE_CLOSE = '</transcript></voice_transcripts>';
const VOICE_HEADER_PREFIXES = [
  '[Voice message:',
  '[Spoiler voice message:',
  '[Forwarded voice message:',
  '[Audio:',
  '[Spoiler audio:',
] as const;

type VoiceTranscriptWriterClient = Pick<
  PrismaClient,
  'conversationHistory' | 'personaPersonalityDigest' | '$executeRaw'
>;

export interface UpdateStoredVoiceTranscriptsInput {
  discordMessageId: string;
  channelId?: string;
  transcript: string;
  stt?: SttTranscriptionMetadata;
}

export interface UpdateStoredVoiceTranscriptsResult {
  updatedCount: number;
  updatedRowIds: string[];
}

function isVoiceHeaderLine(line: string): boolean {
  if (!line.endsWith(']')) {
    return false;
  }
  return VOICE_HEADER_PREFIXES.some(prefix => line.startsWith(prefix));
}

/**
 * Replace the transcript portion of stored user `content`, preserving any
 * surrounding header/caption text and neutralizing wrapper closing tags and
 * forged header markers inside the new transcript.
 *
 * Uses substring indexing (`indexOf`), never regex on XML tags.
 */
export function replaceStoredVoiceTranscript(
  existingContent: string,
  newTranscript: string
): string {
  const safeTranscript = neutralizeWrapperClosingTags(neutralizeHeaderMarkers(newTranscript));

  const openIdx = existingContent.indexOf(VOICE_OPEN);
  if (openIdx !== -1) {
    const bodyStart = openIdx + VOICE_OPEN.length;
    const closeIdx = existingContent.indexOf(VOICE_CLOSE, bodyStart);
    if (closeIdx !== -1) {
      return `${existingContent.slice(0, bodyStart)}${safeTranscript}${existingContent.slice(closeIdx)}`;
    }
  }

  const newlineIdx = existingContent.indexOf('\n');
  const firstLine = newlineIdx === -1 ? existingContent : existingContent.slice(0, newlineIdx);
  if (isVoiceHeaderLine(firstLine)) {
    return `${firstLine}\n${VOICE_OPEN}${safeTranscript}${VOICE_CLOSE}`;
  }

  return newTranscript;
}

async function applyRowTranscriptUpdate(
  prisma: Pick<PrismaClient, '$executeRaw'>,
  rowId: string,
  newContent: string,
  tokenCount: number,
  stt: SttTranscriptionMetadata | undefined
): Promise<number> {
  if (stt !== undefined) {
    const serializedPatch = JSON.stringify({ voiceTranscription: stt });
    return prisma.$executeRaw`
      UPDATE conversation_history
      SET content = ${newContent},
          token_count = ${tokenCount},
          message_metadata = CASE WHEN jsonb_typeof(message_metadata) = 'object'
                                  THEN message_metadata ELSE '{}'::jsonb END
                             || ${serializedPatch}::jsonb,
          updated_at = NOW()
      WHERE id = ${rowId}::uuid
        AND deleted_at IS NULL
    `;
  }

  return prisma.$executeRaw`
    UPDATE conversation_history
    SET content = ${newContent},
        token_count = ${tokenCount},
        updated_at = NOW()
    WHERE id = ${rowId}::uuid
      AND deleted_at IS NULL
  `;
}

/**
 * Overwrite stored voice transcripts on all live user `conversation_history`
 * rows matching `discordMessageId` (optionally scoped to `channelId`).
 *
 * Newest non-empty transcript wins regardless of caller or STT engine.
 * Empty/whitespace transcripts no-op immediately without querying the database.
 */
export async function updateStoredVoiceTranscripts(
  prisma: VoiceTranscriptWriterClient,
  input: UpdateStoredVoiceTranscriptsInput
): Promise<UpdateStoredVoiceTranscriptsResult> {
  if (input.transcript.trim().length === 0) {
    return { updatedCount: 0, updatedRowIds: [] };
  }

  const rows = await prisma.conversationHistory.findMany({
    where: {
      role: MessageRole.User,
      deletedAt: null,
      discordMessageId: { has: input.discordMessageId },
      ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
    },
    select: {
      id: true,
      personalityId: true,
      content: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
  });

  if (rows.length === 0) {
    return { updatedCount: 0, updatedRowIds: [] };
  }

  const updatedRowIds: string[] = [];
  const rewordedByPersonality = new Map<string, string[]>();

  for (const row of rows) {
    const newContent = replaceStoredVoiceTranscript(row.content, input.transcript);
    const tokenCount = countTextTokens(newContent);
    const rowsAffected = await applyRowTranscriptUpdate(
      prisma,
      row.id,
      newContent,
      tokenCount,
      input.stt
    );

    if (rowsAffected > 0) {
      updatedRowIds.push(row.id);
      if (stripWhitespace(newContent) !== stripWhitespace(row.content)) {
        const list = rewordedByPersonality.get(row.personalityId);
        if (list !== undefined) {
          list.push(row.id);
        } else {
          rewordedByPersonality.set(row.personalityId, [row.id]);
        }
      }
    }
  }

  for (const [personalityId, rowIds] of rewordedByPersonality) {
    await clearDigestsUsingRows(prisma, { personalityId, rowIds });
  }

  return {
    updatedCount: updatedRowIds.length,
    updatedRowIds,
  };
}

/**
 * Merge internal `voiceTranscription` metadata onto the trigger user message
 * for an LLM-pipeline turn. Never throws — metadata recording is best-effort.
 */
export async function writeTriggerVoiceTranscriptionMetadata(
  prisma: RawCapableConversationHistoryClient,
  scope: TriggerMessageScope,
  triggerMessageId: string | undefined,
  stt: SttTranscriptionMetadata
): Promise<boolean> {
  try {
    const target = await findTriggerMessage(prisma, scope, triggerMessageId);
    if (target === null) {
      logger.debug(
        { channelId: scope.channelId, personalityId: scope.personalityId },
        'No user message found to store voice transcription metadata on'
      );
      return false;
    }

    const result = await mergeMessageMetadata(
      prisma,
      target.id,
      { voiceTranscription: stt },
      { operation: 'voice-transcription-metadata' }
    );

    if (result === 'missing') {
      logger.warn(
        { messageId: target.id },
        'Trigger row vanished before voice transcription metadata merge'
      );
    }

    return result === 'updated';
  } catch (error) {
    logger.warn({ err: error }, 'Failed to store voice transcription metadata');
    return false;
  }
}
