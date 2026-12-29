/**
 * Live Discord message sync API schemas (deletes + edits).
 *
 * Split out of `internal.ts` to keep that file under the 400-line `max-lines`
 * cap and explicitly re-exported from `internal.ts` so callers keep importing
 * from `@tzurot/common-types/schemas/api/internal`.
 */

import { z } from 'zod';
import { DISCORD_LIMITS, DISCORD_SNOWFLAKE } from '../../constants/discord.js';

const snowflakeSchema = z.string().regex(DISCORD_SNOWFLAKE.PATTERN);

// ============================================================================
// POST /internal/conversation/messages-deleted
// Live Discord message deletion report: bot-client forwards batched
// MESSAGE_DELETE / MESSAGE_DELETE_BULK ids, and optional absence evidence
// (without message content) when the gateway asks for it to judge user rows
// against PluralKit reposts.
// ============================================================================

export const ReportDeletedMessagesRequestSchema = z.object({
  channelId: snowflakeSchema,
  deletedMessageIds: z.array(snowflakeSchema).min(1).max(100),
  evidence: z
    .object({
      observedBefore: snowflakeSchema,
      complete: z.boolean(),
      messages: z
        .array(
          z.object({
            discordMessageId: snowflakeSchema,
            foreignWebhook: z.object({ applicationId: snowflakeSchema.optional() }).optional(),
          })
        )
        .max(100),
    })
    .optional(),
});

export type ReportDeletedMessagesRequest = z.infer<typeof ReportDeletedMessagesRequestSchema>;

export const ReportDeletedMessagesResponseSchema = z.object({
  forgotten: z.number().int().nonnegative(),
  needsEvidence: z.array(snowflakeSchema),
  deferred: z.array(snowflakeSchema),
  unmatched: z.array(snowflakeSchema),
});

export type ReportDeletedMessagesResponse = z.infer<typeof ReportDeletedMessagesResponseSchema>;

// ============================================================================
// POST /internal/conversation/messages-edited
// Live Discord message edit report: bot-client forwards batched user-message
// MESSAGE_UPDATE edits (id + raw content) so stored history, memories,
// pending memories, derived facts, and recaps update without waiting for the
// next opportunistic channel sync.
// ============================================================================

export const ReportEditedMessagesRequestSchema = z.object({
  channelId: snowflakeSchema,
  edits: z
    .array(
      z.object({
        discordMessageId: snowflakeSchema,
        /** Raw Discord content. May be empty (e.g. voice messages). Capped at Discord's Nitro max length. */
        content: z.string().max(DISCORD_LIMITS.CHAT_MESSAGE_INPUT_MAX_LENGTH),
      })
    )
    .min(1)
    .max(100),
});

export type ReportEditedMessagesRequest = z.infer<typeof ReportEditedMessagesRequestSchema>;

export const ReportEditedMessagesResponseSchema = z.object({
  /** Number of history rows whose content was updated. */
  updated: z.number().int().nonnegative(),
  /** Requested Discord message IDs that matched no live user row in the channel. */
  unmatched: z.array(snowflakeSchema),
});

export type ReportEditedMessagesResponse = z.infer<typeof ReportEditedMessagesResponseSchema>;
