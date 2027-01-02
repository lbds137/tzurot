/**
 * Audio transcription job result types and Zod contract schema.
 *
 * Produced by: ai-worker (AudioTranscriptionJob.ts)
 * Consumed by: api-gateway (transcribe.ts), ai-worker (DependencyStep.ts), bot-client
 */

import { z } from 'zod';
import type { FooterStyle } from '../constants/footerVocabulary.js';
import { type SttProvider, STT_PROVIDERS, STT_FAILURE_REASONS } from './sttProvider.js';

/** Wire-level audio transcription failure reason — see {@link STT_FAILURE_REASONS}. */
export type SttFailureReason = (typeof STT_FAILURE_REASONS)[number];

/**
 * Audio transcription result
 */
export interface AudioTranscriptionResult {
  requestId: string;
  success: boolean;
  /** Transcribed text (uses 'content' for consistency with LLMGenerationResult) */
  content?: string;
  /** Original attachment URL (for converting to ProcessedAttachment) */
  attachmentUrl?: string;
  /** Original attachment name */
  attachmentName?: string;
  /** If from a referenced message, the reference number (1-indexed) */
  sourceReferenceNumber?: number;
  /** Error message if failed */
  error?: string;
  /** Machine-readable failure cause (set only when success=false). Drives the
   *  bot-client's user-facing message — see {@link SttFailureReason}. */
  failureReason?: SttFailureReason;
  /** Which STT provider produced the transcript; surfaced as user-visible attribution. */
  provider?: SttProvider;
  /** Internal STT engine identifier (e.g. 'nemo', 'parakeet-cpp', 'mistral', 'elevenlabs'). */
  sttEngine?: string;
  /** Internal STT engine/model version identifier. */
  sttVersion?: string;
  /**
   * User's resolved `footerStyle` user-default. When `'off'`, bot-client
   * suppresses the `-# via X` attribution line beneath voice
   * transcripts. Optional for backward compatibility: `undefined` preserves
   * the legacy behavior of always showing the footer when a provider is
   * known. Resolved server-side by the transcribe route's own inline read
   * (`resolveFooterStyle` in `services/api-gateway/src/routes/ai/transcribe.ts`).
   *
   * **Populated only on the synchronous `?wait=true` path** of the
   * api-gateway transcribe route.
   */
  footerStyle?: FooterStyle;
  metadata?: {
    processingTimeMs?: number;
    duration?: number;
  };
}

/**
 * Audio Transcription Result Schema
 * SINGLE SOURCE OF TRUTH for audio transcription job results
 *
 * Produced by: ai-worker (AudioTranscriptionJob.ts)
 * Consumed by: api-gateway (transcribe.ts), ai-worker (DependencyStep.ts)
 */
export const audioTranscriptionResultSchema = z.object({
  requestId: z.string(),
  success: z.boolean(),
  /** Transcribed text (uses 'content' for consistency with LLMGenerationResult) */
  content: z.string().optional(),
  /** Original attachment URL (for converting to ProcessedAttachment) */
  attachmentUrl: z.string().optional(),
  /** Original attachment name */
  attachmentName: z.string().optional(),
  /** If from a referenced message, the reference number (1-indexed) */
  sourceReferenceNumber: z.number().optional(),
  /** Error message if failed */
  error: z.string().optional(),
  /** Machine-readable failure cause (set only when success=false) — see SttFailureReason. */
  failureReason: z.enum(STT_FAILURE_REASONS).optional(),
  /** Which STT provider produced the transcript; surfaced as user-visible attribution. */
  provider: z.enum(STT_PROVIDERS).optional(),
  /** Internal STT engine identifier. */
  sttEngine: z.string().min(1).optional(),
  /** Internal STT engine/model version identifier. */
  sttVersion: z.string().min(1).optional(),
  metadata: z
    .object({
      processingTimeMs: z.number().optional(),
      duration: z.number().optional(),
    })
    .optional(),
});
