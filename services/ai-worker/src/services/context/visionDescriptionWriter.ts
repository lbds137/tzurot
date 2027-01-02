/**
 * Worker-side vision-description persistence: the producer of attachment
 * descriptions persists them.
 *
 * The trigger user message is saved pre-submission with PLACEHOLDER
 * attachment text; once vision/transcription completes, the row's content is
 * upgraded to the rich descriptions. This write previously lived in
 * bot-client's delivery path (a result round-trip through Discord delivery),
 * which coupled the upgrade to generation success and left the placeholder
 * window open for the whole generation. Writing here — immediately
 * post-vision, via the worker's OWN Prisma (an AI-domain write, same class
 * as memory writes) — shrinks that window and persists descriptions even
 * when generation later fails.
 *
 * Never throws: the upgrade is an enhancement to history quality, not a
 * pipeline-critical step. A failed write leaves placeholders — the same
 * acceptable degradation the bot-side path had.
 */

import { AttachmentType } from '@tzurot/common-types/constants/media';
import { type JobContext } from '@tzurot/common-types/types/jobs';
import { type SttTranscriptionMetadata } from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  type ConversationHistoryService,
  type TriggerMessageScope,
} from '@tzurot/conversation-history';
import { buildAttachmentDescriptions } from '../RAGUtils.js';
import type { ProcessedAttachment } from '../MultimodalProcessor.js';

const logger = createLogger('VisionDescriptionWriter');

export type TriggerVoiceMetadataWriter = (
  scope: TriggerMessageScope,
  triggerMessageId: string | undefined,
  stt: SttTranscriptionMetadata
) => Promise<boolean>;

export class VisionDescriptionWriter {
  constructor(
    private readonly history: ConversationHistoryService,
    private readonly voiceMetadataWriter?: TriggerVoiceMetadataWriter
  ) {}

  /**
   * Upgrade the trigger user message's placeholders to rich descriptions.
   *
   * The enriched content mirrors the retired bot-side composition:
   * `message + '\n\n' + descriptions`, or descriptions alone when the
   * message contributes no user-typed text (image-only or voice triggers).
   */
  async persistTriggerDescriptions(opts: {
    jobId: string | number | undefined;
    message: string | object;
    /**
     * The user's ACTUAL typed content for this turn
     * (`context.rawAssemblyInputs.rawMessageContent`), which discriminates a
     * voice trigger from a typed one. `''` means the user typed nothing — a
     * Discord voice message by producer contract — and `opts.message` at this
     * point in the pipeline still holds the bot-side STT transcript, so
     * prefixing it would store the spoken words twice: once bare and once
     * inside the attachment descriptions' `<voice_transcripts>` block.
     * `undefined` (no raw inputs on the payload) keeps the message prefix.
     */
    rawMessageContent: string | undefined;
    jobContext: JobContext;
    personalityId: string;
    processedAttachments: ProcessedAttachment[];
  }): Promise<void> {
    try {
      const { jobContext, personalityId } = opts;
      const descriptions = buildAttachmentDescriptions(opts.processedAttachments);
      // length check too: unrecognized attachment types format to '' and the
      // builder joins them to an empty string rather than undefined.
      if (descriptions === undefined || descriptions.length === 0) {
        return;
      }
      if (
        typeof opts.message !== 'string' ||
        jobContext.channelId === undefined ||
        jobContext.channelId.length === 0 ||
        jobContext.activePersonaId === undefined
      ) {
        logger.debug(
          { jobId: opts.jobId },
          'Skipping vision-description persist (non-string message or missing channel/persona)'
        );
        return;
      }

      // A typed-nothing turn contributes no prefix: the descriptions carry the
      // whole of what the user said. Only an explicit `''` suppresses it —
      // `undefined` means the payload carried no raw inputs to discriminate on,
      // so the prefix is kept defensively.
      const keepMessagePrefix = opts.rawMessageContent !== '';
      const enrichedContent =
        keepMessagePrefix && opts.message.length > 0
          ? `${opts.message}\n\n${descriptions}`
          : descriptions;

      const updated = await this.history.updateLastUserMessage(
        jobContext.channelId,
        personalityId,
        jobContext.activePersonaId,
        enrichedContent,
        // Same targeting as the reference write, so a second message arriving
        // mid-generation can't get one job's content and another's references.
        { triggerMessageId: jobContext.triggerMessageId }
      );
      if (updated && this.voiceMetadataWriter !== undefined) {
        const audioWithStt = opts.processedAttachments.find(
          att =>
            att.type === AttachmentType.Audio &&
            att.processingFailed !== true &&
            att.sttEngine !== undefined &&
            att.sttEngine.length > 0 &&
            att.sttVersion !== undefined &&
            att.sttVersion.length > 0
        );
        if (audioWithStt?.sttEngine !== undefined && audioWithStt.sttVersion !== undefined) {
          await this.voiceMetadataWriter(
            {
              channelId: jobContext.channelId,
              personalityId,
              personaId: jobContext.activePersonaId,
            },
            jobContext.triggerMessageId,
            {
              engine: audioWithStt.sttEngine,
              version: audioWithStt.sttVersion,
              transcribedAt: new Date().toISOString(),
            }
          );
        }
      }
      logger.debug(
        { jobId: opts.jobId, updated, descriptionLength: descriptions.length },
        'Upgraded trigger-message placeholders to rich attachment descriptions'
      );
    } catch (error) {
      logger.warn(
        { err: error, jobId: opts.jobId },
        'Vision-description persist failed (placeholders remain)'
      );
    }
  }
}
