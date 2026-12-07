/**
 * Attachment Processor Types
 *
 * Pure option interfaces extracted from `AttachmentProcessor.ts` to keep the
 * processor module well under the ESLint line ceiling.
 */

import type { Logger } from 'pino';
import { type AIProvider } from '@tzurot/common-types/constants/ai';
import {
  type ReferencedMessage,
  type ReferenceAuthorRole,
} from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type SttDispatch } from '@tzurot/common-types/types/sttProvider';
import type { ProcessedAttachment } from './MultimodalProcessor.js';
import type { VisionLoggingContext } from './multimodal/VisionProcessor.js';

/**
 * Options for processing a single attachment
 */
export interface ProcessSingleAttachmentOptions {
  /** Attachment to process */
  attachment: NonNullable<ReferencedMessage['attachments']>[0];
  /** Reference number for logging */
  referenceNumber: number;
  /** Personality configuration */
  personality: LoadedPersonality;
  /** Whether the user is in guest mode (no BYOK API key) */
  isGuestMode: boolean;
  /** Pre-processed attachments for this reference (optional) */
  preprocessedAttachments?: ProcessedAttachment[];
  /** User's BYOK API key (resolved for the **vision provider**) */
  userApiKey?: string;
  /** Resolved STT dispatch (provider + matching BYOK key when applicable). */
  sttDispatch?: SttDispatch;
  /**
   * The REFERENCE's raw authorship stamp (not the derived render role) — used
   * only to gate voice STT. `'assistant'` means one of our own personas (self
   * or sibling); absent/`'user'`/`'bot'` leave today's behavior untouched. See
   * `@tzurot/common-types/utils/ownVoice` (`isOwnPersonaVoice`).
   */
  authorRole?: ReferenceAuthorRole;
  /** Diagnostic context for vision-failure logging (see VisionLoggingContext in VisionProcessor.ts) */
  loggingContext?: VisionLoggingContext;
  /** Explicit provider for vision calls (from `detectVisionProvider` on the personality's vision model) */
  visionProvider?: AIProvider;
  /** Pre-resolved vision model (from `resolveVisionConfig`); honored over `selectVisionModel`. */
  model?: string;
  /** Upstream vision auth failed fast or threw — skip un-preprocessed image vision calls. */
  visionUnavailable?: boolean;
  /** Logger bound to the request (or the module logger when no id was threaded) */
  log: Logger;
}

/**
 * Options for processing an image attachment (internal)
 */
export interface ProcessImageOptions {
  attachment: ProcessSingleAttachmentOptions['attachment'];
  referenceNumber: number;
  personality: LoadedPersonality;
  isGuestMode: boolean;
  preprocessed?: ProcessedAttachment;
  /** User's BYOK API key (resolved for the **vision provider**) */
  userApiKey?: string;
  /** Diagnostic context for vision-failure logging */
  loggingContext?: VisionLoggingContext;
  /** Explicit provider for vision calls */
  visionProvider?: AIProvider;
  /** Pre-resolved vision model (from `resolveVisionConfig`); honored over `selectVisionModel`. */
  model?: string;
  /** Upstream vision auth failed fast or threw — skip un-preprocessed image vision calls. */
  visionUnavailable?: boolean;
  /** Logger bound to the request (or the module logger when no id was threaded) */
  log: Logger;
}

/**
 * Options for processing all attachments in parallel
 */
export interface ProcessAttachmentsOptions {
  attachments: ReferencedMessage['attachments'];
  referenceNumber: number;
  personality: LoadedPersonality;
  isGuestMode: boolean;
  preprocessedAttachments?: ProcessedAttachment[];
  /** User's BYOK API key (resolved for the **vision provider**) */
  userApiKey?: string;
  /** Resolved STT dispatch (provider + matching BYOK key when applicable). */
  sttDispatch?: SttDispatch;
  /**
   * The REFERENCE's raw authorship stamp (not the derived render role) — used
   * only to gate voice STT. `'assistant'` means one of our own personas (self
   * or sibling); absent/`'user'`/`'bot'` leave today's behavior untouched. See
   * `@tzurot/common-types/utils/ownVoice` (`isOwnPersonaVoice`).
   */
  authorRole?: ReferenceAuthorRole;
  /** Diagnostic context for vision-failure logging */
  loggingContext?: VisionLoggingContext;
  /** Explicit provider for vision calls (from `detectVisionProvider` on the personality's vision model) */
  visionProvider?: AIProvider;
  /** Pre-resolved vision model (from `resolveVisionConfig`); honored over `selectVisionModel`. */
  model?: string;
  /** Upstream vision auth failed fast or threw — skip un-preprocessed image vision calls. */
  visionUnavailable?: boolean;
  /**
   * Pure correlation: it never changes what is rendered, it only lets this
   * module's logs name the request whose attachment enrichment failed. Undefined
   * for callers that thread no correlation id — those fall back to the module
   * logger and behave exactly as before.
   */
  requestId?: string;
}

/** Options for processing a voice attachment (internal) */
export interface ProcessVoiceOptions {
  attachment: ProcessSingleAttachmentOptions['attachment'];
  referenceNumber: number;
  log: Logger;
  preprocessed?: ProcessedAttachment;
  sttDispatch?: SttDispatch;
  authorRole?: ReferenceAuthorRole;
  /** True when the audio arrived as a plain file upload rather than a Discord voice message; marks the transcript as shared media. */
  sharedFile?: boolean;
  /** Bytes the plain-WebM sniff already fetched, passed through to `transcribeAudio` so they are not downloaded twice. */
  prefetched?: ArrayBuffer;
}
