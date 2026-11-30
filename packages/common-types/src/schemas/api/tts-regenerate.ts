/**
 * Zod schemas for /user/history/tts-regenerate endpoint
 *
 * Validates the request body for regenerating a character reply's TTS voice
 * audio after an Edit Response or Reroll. The caller sends the primary stored
 * Discord message id plus the reply's channel id; the gateway derives the owner
 * scope, the personality and the stored (edited) text server-side — no
 * client-sent text.
 */

import { z } from 'zod';
import { DiscordSnowflakeSchema } from './internal.js';

export const TtsRegenerateRequestSchema = z.object({
  messageId: z.string().min(1, 'messageId is required'),
  /** The reply message's own channel id (as the normal path's message.channel.id): keys the
   *  channel-scoped Voice Response Mode override, as a generation's channelId does. */
  channelId: DiscordSnowflakeSchema,
});

export const TtsRegenerateResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('regenerated'),
    /** Redis key of the regenerated audio buffer (read back by bot-client). */
    key: z.string(),
    /** HTTP content type of the stored audio (e.g. 'audio/ogg'). */
    contentType: z.string(),
    /** Personality slug for the attachment filename (`{clientId}-{slug}-{ts}.{ext}`) —
     *  the receive-side STT classifier keys on this shape. */
    personalitySlug: z.string(),
    /** Provider that actually produced the audio (post-fallback walk). */
    providerUsed: z.string().optional(),
    /** Whether the dispatcher fell through to a fallback provider. */
    usedFallback: z.boolean().optional(),
  }),
  /** Voice was turned off (route pre-gate or the job's re-check): no bill, no audio. */
  z
    .object({
      status: z.literal('skipped'),
    })
    .strict(),
]);

export type TtsRegenerateRequest = z.infer<typeof TtsRegenerateRequestSchema>;
export type TtsRegenerateResponse = z.infer<typeof TtsRegenerateResponseSchema>;
