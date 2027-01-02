/**
 * Voice Transcription Service
 *
 * Handles voice message detection, transcription, and caching.
 * Sends transcription to Discord and stores in Redis for personality processing.
 */

import type { Message, MessageMentionOptions } from 'discord.js';
import { DISCORD_LIMITS } from '@tzurot/common-types/constants/discord';
import { splitMessage } from '@tzurot/common-types/utils/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { voiceTranscriptCache } from '../redis.js';
import { hasVoiceAttachments } from '../utils/forwardedMessageUtils.js';
import { sendTypingIndicator } from '../utils/typingErrorClassifier.js';
import {
  classifyOwnBotVoiceAudio,
  classifyTranscriptionErrorMessage,
  formatProviderAttribution,
  resolveVoiceTranscriptionAttachments,
  transcribeVoiceAttachments,
  type TranscriptionAttachment,
} from '../utils/voiceTranscriptionHelper.js';
import { VoiceTranscriptOrdering } from './VoiceTranscriptOrdering.js';

const logger = createLogger('VoiceTranscriptionService');

/** Interval for refreshing the typing indicator (Discord expires at ~10s, matches JobTracker.ts) */
const TYPING_INDICATOR_INTERVAL_MS = 8000;

/**
 * Elapsed wall time after which ONE "taking longer than expected" notice is
 * sent (then deleted on completion — same discipline as JobTracker's
 * TAKING_LONGER notification). Sized for the voice-engine's serverless cold
 * start (~56s boot, 120s warmup budget): a warm transcription returns in a
 * few seconds, so crossing this threshold almost always means a cold start
 * the user would otherwise experience as unexplained silence. Checked on the
 * 8s typing cadence, so the notice actually lands at the first tick past the
 * threshold (~24s).
 */
const TRANSCRIPTION_TAKING_LONGER_MS = 20_000;

/**
 * The one-shot "taking longer" notice lifecycle (mirrors JobTracker's
 * TAKING_LONGER discipline): sent at most once past the elapsed threshold,
 * captured so it can be deleted on completion, with a race guard for a send
 * still in flight when the transcription finishes. The STT wait is a
 * synchronous long-poll with no progress channel, so status is a function of
 * local elapsed time only — the fast path (warm engine, cache hits) never
 * crosses the threshold and sees nothing beyond the typing indicator.
 */
class TakingLongerNotice {
  private readonly startTime = Date.now();
  private notified = false;
  private finished = false;
  private sentMessage: Message | null = null;

  constructor(private readonly sourceMessage: Message) {}

  /** Called on each typing tick — sends the notice once past the threshold. */
  onTick(): void {
    const channel = this.sourceMessage.channel;
    if (
      this.notified ||
      !('send' in channel) ||
      Date.now() - this.startTime <= TRANSCRIPTION_TAKING_LONGER_MS
    ) {
      return;
    }
    // Flag BEFORE the async send — prevents a double-send if the next tick
    // fires while this send is in flight (JobTracker.ts pattern).
    this.notified = true;
    void channel
      .send(
        '⏱️ Transcription is taking longer than expected — the voice service may be waking up. Hang tight…'
      )
      .then(sent => {
        if (this.finished) {
          // Finished while the send was in flight — the notice is already
          // stale; remove it instead of stranding it.
          void sent.delete().catch((deleteError: unknown) => {
            logger.debug(
              { err: deleteError, messageId: this.sourceMessage.id },
              'Failed to delete stale taking-longer notice (send raced completion)'
            );
          });
        } else {
          this.sentMessage = sent;
        }
      })
      .catch((sendError: unknown) => {
        logger.debug(
          { err: sendError, messageId: this.sourceMessage.id },
          'Taking-longer notice failed to send'
        );
      });
  }

  /**
   * Delete the notice so it doesn't linger as a false "still stuck" signal
   * next to the transcript/error (JobTracker.ts does the same on completion).
   */
  async finish(): Promise<void> {
    this.finished = true;
    if (this.sentMessage !== null) {
      await this.sentMessage.delete().catch((deleteError: unknown) => {
        logger.debug(
          { err: deleteError, messageId: this.sourceMessage.id },
          'Failed to delete taking-longer notice'
        );
      });
    }
  }
}

/**
 * Start the typing indicator interval and one-shot taking-longer notice for a
 * voice transcription, returning an idempotent stopper so callers can clear
 * both before buffering a ready transcript behind an earlier clip.
 */
function startTranscriptionIndicators(message: Message): () => Promise<void> {
  let typingInterval: NodeJS.Timeout | undefined;
  const notice = new TakingLongerNotice(message);
  let stopped = false;

  // Show typing indicator (if channel supports it). All sendTyping calls
  // route through the helper for fire-and-forget semantics + latency
  // telemetry — see sendTypingIndicator's docstring for why we never
  // await sendTyping directly.
  //
  // Order matters: arm the interval BEFORE the initial send so that if
  // the initial send fails with `channel-unreachable`, handleTypingError
  // can clear the interval immediately. Reversed order means the initial
  // send sees `typingInterval = undefined` and the interval fires once
  // more before self-terminating. JobTracker.trackJob uses this same
  // order for the same reason.
  if ('sendTyping' in message.channel) {
    const channel = message.channel;
    typingInterval = setInterval(() => {
      sendTypingIndicator(channel, {
        logger,
        source: 'voice-transcription-interval',
        typingInterval,
        extraContext: { messageId: message.id },
      });
      notice.onTick();
    }, TYPING_INDICATOR_INTERVAL_MS);
    sendTypingIndicator(channel, {
      logger,
      source: 'voice-transcription-initial',
      typingInterval,
      extraContext: { messageId: message.id },
    });
  }

  return async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (typingInterval !== undefined) {
      clearInterval(typingInterval);
      typingInterval = undefined;
    }
    await notice.finish();
  };
}

/** Inlines attribution on the last chunk; spills to a follow-up reply when inlining would exceed Discord's per-message length limit. */
async function sendTranscriptChunks(
  message: Message,
  chunks: string[],
  attribution: string | null
): Promise<void> {
  const allowedMentions: MessageMentionOptions = { parse: [], repliedUser: false };

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;

    // Non-last chunks (and last chunk with no attribution to append) just go out as-is.
    if (!isLast || attribution === null) {
      await message.reply({ content: chunks[i], allowedMentions });
      continue;
    }

    // Last chunk + attribution present: try inline; spill to a follow-up if too long.
    const withAttribution = `${chunks[i]}\n${attribution}`;
    if (withAttribution.length > DISCORD_LIMITS.MESSAGE_LENGTH) {
      await message.reply({ content: chunks[i], allowedMentions });
      await message.reply({ content: attribution, allowedMentions });
    } else {
      await message.reply({ content: withAttribution, allowedMentions });
    }
  }
}

/**
 * Result of voice transcription
 */
interface VoiceTranscriptionResult {
  /** Transcript text */
  transcript: string;
  /** Whether the message also targets a personality (mention/reply) */
  continueToPersonalityHandler: boolean;
  /** Internal STT engine identifier (not user-visible). */
  sttEngine?: string;
  /** Internal STT engine/model version identifier (not user-visible). */
  sttVersion?: string;
}

/**
 * Handles voice message transcription and caching
 */
export class VoiceTranscriptionService {
  constructor(private readonly ordering: VoiceTranscriptOrdering = new VoiceTranscriptOrdering()) {}

  /** Flush any buffered transcript replies in send order during shutdown. */
  shutdown(): Promise<void> {
    return this.ordering.shutdown();
  }

  /**
   * Check if message contains voice attachment (in direct attachments or forwarded
   * message snapshots).
   *
   * Kept as a method rather than an import at the call site so VoiceMessageProcessor
   * retains an injectable seam over this service; the detection itself is the shared
   * one — direct attachments first, then the forwarded-snapshot detector, which reads
   * the `isVoiceMessage` flag `extractAttachments` computed from the RAW snapshot
   * attachment (including the duration fallback for content-type-less snapshots).
   */
  hasVoiceAttachment(message: Message): boolean {
    return hasVoiceAttachments(message);
  }

  /**
   * Transcribe voice message and send to Discord
   *
   * @param message - Discord message with voice attachment
   * @param hasMention - Whether message also has personality mention
   * @param isReply - Whether message is a reply
   * @returns Transcript text if successful, undefined on error
   */
  async transcribe(
    message: Message,
    hasMention: boolean,
    isReply: boolean
  ): Promise<VoiceTranscriptionResult | null> {
    // Skip transcription of bot's own voice messages (e.g., forwarded TTS)
    if (message.author.id === message.client.user?.id) {
      logger.debug({ messageId: message.id }, 'Skipping transcription of bot own message');
      return null;
    }

    // Extract voice attachment metadata first (direct + forwarded snapshot
    // paths). Doing this BEFORE the typing indicator + gateway call lets us
    // bail out early when the audio is our own bot's TTS output (encoded in
    // the filename) — no STT cost, no fake typing indicator, no wait.
    const attachments = resolveVoiceTranscriptionAttachments(message);

    // Bot-authored audio short-circuit. Discord's MessageSnapshot strips
    // author metadata from forwards (see botAudioClassifier.ts), so the only
    // reliable signal that the inner audio came from our own TTS is the
    // attachment filename, which we control at upload time. The classifier
    // check itself is synchronous (regex per attachment) — the async cache
    // write only fires on the matched branch, keeping the unmatched
    // path microtask-equivalent to the pre-fix behavior.
    const ownAuthoredSlugs = classifyOwnBotVoiceAudio(attachments, message.client.user?.id);
    if (ownAuthoredSlugs !== null) {
      return this.handleOwnBotAudio(attachments, ownAuthoredSlugs, hasMention, isReply);
    }

    const slot = this.ordering.register(message.channelId, message.id, message.createdTimestamp);
    const stopIndicators = startTranscriptionIndicators(message);
    try {
      // Send transcribe job to api-gateway (include userId for BYOK key resolution
      // and channelId for footerStyle cascade resolution) and cache the result
      // before Discord replies. `checkCacheFirst` is intentionally omitted here
      // to preserve existing auto-transcription behavior.
      const response = await transcribeVoiceAttachments(attachments, {
        userId: message.author.id,
        channelId: message.channelId,
      });

      // Stop typing and clear any taking-longer notice before buffering for
      // delivery so a fast later clip never emits a duplicate notice while waiting.
      await stopIndicators();

      // Chunk the transcript (respecting 2000 char Discord limit)
      const chunks = splitMessage(response.content);

      logger.info(
        { chars: response.content.length, chunks: chunks.length },
        'Transcription complete'
      );

      // Hold back posting only (never transcribing or caching) until no earlier
      // voice message in this channel is still pending, or the bounded wait expires.
      // These appear BEFORE the personality webhook response so the user
      // sees their transcript first. Footer is suppressed when the user
      // has set `footerStyle: 'off'` (resolved server-side).
      await this.ordering.deliver(slot, () =>
        sendTranscriptChunks(
          message,
          chunks,
          formatProviderAttribution(response.provider, response.footerStyle)
        )
      );

      // Determine if we should continue to personality handler
      const continueToPersonalityHandler = hasMention || isReply;

      if (continueToPersonalityHandler) {
        logger.debug(
          'Voice message with personality mention/reply - continuing to personality handler'
        );
      }

      return {
        transcript: response.content,
        continueToPersonalityHandler,
        ...(response.sttEngine !== undefined ? { sttEngine: response.sttEngine } : {}),
        ...(response.sttVersion !== undefined ? { sttVersion: response.sttVersion } : {}),
      };
    } catch (error) {
      await stopIndicators();
      logger.error({ err: error }, 'Error transcribing voice message');

      const userMessage = classifyTranscriptionErrorMessage(error);

      await this.ordering.deliver(slot, async () => {
        await message
          .reply({
            content: userMessage,
            allowedMentions: { parse: [], repliedUser: false },
          })
          .catch(replyError => {
            logger.warn(
              { err: replyError, messageId: message.id },
              'Failed to send error message to user'
            );
          });
      });
      return null;
    } finally {
      this.ordering.release(slot);
      await stopIndicators();
    }
  }

  /**
   * Async path for bot-authored audio: cache the placeholder and return it as
   * the transcript (model-facing context only), then bail. Deliberately
   * silent — the skip is logged, never announced in-channel. "We didn't
   * re-transcribe our own TTS" is an implementation detail the user shouldn't
   * see; if the forward addresses the bot (mention/reply), the persona handler
   * still produces a normal response using the cached placeholder as context.
   * Called only when `classifyAsOwnBotAudio` matched.
   */
  private async handleOwnBotAudio(
    attachments: TranscriptionAttachment[],
    slugs: string[],
    hasMention: boolean,
    isReply: boolean
  ): Promise<VoiceTranscriptionResult> {
    const slugLabel = slugs.length > 0 ? slugs.join(', ') : 'one of our personas';
    const placeholder = `🔁 *Forwarded voice message originally spoken by \`${slugLabel}\` — original audio not re-transcribed.*`;
    logger.info(
      { slugs, attachmentCount: attachments.length },
      'Skipping STT for own-bot forwarded voice message'
    );
    // Cache the placeholder so a re-forward of the same attachment hits the
    // cache instead of re-running this classifier (cheap, but consistent with
    // the existing cache pattern for human-authored transcripts). Pass
    // `originalUrl` to match store-1 + the ai-worker lookup key.
    for (const attachment of attachments) {
      await voiceTranscriptCache.store(attachment.originalUrl, placeholder);
    }
    return {
      transcript: placeholder,
      continueToPersonalityHandler: hasMention || isReply,
    };
  }
}
