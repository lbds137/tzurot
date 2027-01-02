/**
 * Zod schemas for /ai/transcribe API endpoint inputs
 *
 * Validates request bodies for audio transcription operations.
 */

import { z } from 'zod';

const TranscribeAttachmentSchema = z.object({
  url: z.string().min(1, 'url is required'),
  contentType: z.string().min(1, 'contentType is required'),
  name: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  // Must survive the parse: ai-worker's AudioTranscriptionJob accepts a
  // non-audio (e.g. video/webm) voice attachment only when this is true.
  isVoiceMessage: z.boolean().optional(),
});

export const TranscribeRequestSchema = z.object({
  attachments: z.array(TranscribeAttachmentSchema).min(1, 'At least one attachment is required'),
  userId: z.string().min(1).optional(),
  channelId: z.string().min(1).optional(),
  // Opts a standalone caller (the user-installable context-menu command) into
  // the per-user free voice-engine rolling quota. Omitted/false leaves channel
  // auto-transcription and LLM-pipeline jobs exempt.
  enforceQuota: z.boolean().optional(),
  // When true, skip reading VoiceTranscriptCache so a manual rerun always
  // produces a fresh transcription.
  bypassCache: z.boolean().optional(),
  // Discord message ID whose existing stored ConversationHistory row(s) should
  // be updated with the fresh transcript once transcription completes.
  targetMessageId: z.string().min(1).optional(),
});
