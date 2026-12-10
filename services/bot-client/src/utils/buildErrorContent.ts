/**
 * Build Error Content Utility
 *
 * Shared utility for building user-facing error messages from LLMGenerationResult.
 * Used by both MessageHandler (async job results) and chat.ts (slash command polling).
 */

import {
  formatPersonalityErrorMessage,
  formatErrorSpoiler,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import { sanitizeFooterRefId } from '@tzurot/common-types/constants/footerLines';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';

const DEFAULT_ERROR =
  'Sorry, I encountered an error generating a response. Please try again later.';

/**
 * Build error content for user display
 *
 * If the result has structured error info and a personality error message,
 * formats the message to include error details in Discord spoiler tags.
 * This allows users to see what went wrong while keeping the error message
 * in the personality's voice.
 *
 * When `errorInfo.userActionMessage` is set (approved copy the user must act on,
 * e.g. re-enter a key), it is rendered PLAINLY, never inside a spoiler: it
 * replaces the generic category line on the default branch, follows the
 * personality message on its own line on the personality branch, and is the
 * whole reply when the referenceId is missing.
 *
 * Example with placeholder (formatPersonalityErrorMessage appends the ref spoiler;
 * the placeholder stays in the text):
 *   Input: "Oops! Something went wrong ||*(an error has occurred)*||"
 *   Output: "Oops! Something went wrong ||*(an error has occurred)*|| ||*(error: quota exceeded; ref: m5abc123)*||"
 *
 * Example without placeholder:
 *   Input: "I'm having trouble thinking right now..."
 *   Output: "I'm having trouble thinking right now... ||*(error: quota exceeded; ref: m5abc123)*||"
 */
export function buildErrorContent(result: LLMGenerationResult): string {
  // If we have structured error info, use it for dynamic messaging
  if (result.errorInfo) {
    const { category, referenceId, userActionMessage } = result.errorInfo;
    const actionMessage =
      userActionMessage !== undefined && userActionMessage !== '' ? userActionMessage : undefined;

    // Guard: referenceId is required by Zod schema, but be defensive for edge cases
    if (referenceId === undefined || referenceId.length === 0) {
      if (actionMessage !== undefined) {
        return actionMessage;
      }
      const userMessage = USER_ERROR_MESSAGES[category] ?? DEFAULT_ERROR;
      return result.personalityErrorMessage ?? userMessage;
    }

    // If personality has a custom error message, format it with error details
    if (result.personalityErrorMessage !== undefined && result.personalityErrorMessage !== '') {
      const personalityContent = formatPersonalityErrorMessage(
        result.personalityErrorMessage,
        category,
        referenceId
      );
      return actionMessage === undefined
        ? personalityContent
        : `${personalityContent}\n${actionMessage}`;
    }

    // No personality message - the action copy (when present) replaces the generic
    // category line; either way the spoiler follows
    const userMessage = actionMessage ?? USER_ERROR_MESSAGES[category] ?? DEFAULT_ERROR;
    const spoiler = formatErrorSpoiler(category, referenceId);
    return `${userMessage} ${spoiler}`;
  }

  // No error info available - fall back to basic error message
  return result.personalityErrorMessage ?? DEFAULT_ERROR;
}

/**
 * The error text for a delivery whose footer carries the reference id
 * (`Failed: <reason> · ref <id>`): the spoiler `buildErrorContent` appended is
 * removed, so the id is not shown twice. The strip follows the footer's own
 * rendering: the footer shows the exact ref only when `sanitizeFooterRefId`
 * leaves `referenceId` unchanged, so when any character would be stripped in
 * the footer, the spoiler — which carries the intact id — stays. Only that exact spoiler is
 * removed — a spoiler the personality's own message carries survives.
 * Deliveries with no footer (a plain-reply fallback) keep the
 * `buildErrorContent` text. The ref reaches the `Failed:` footer through the failure
 * metadata (`resultMetadataPassthrough.ts`, rendered by `responseFooter.ts`). Both
 * persistence paths (MessageHandler and SlotDeliveryService) run `stripErrorSpoiler`
 * before saving. `stripErrorSpoiler` removes every `||*(...)*||`-shaped token, so the
 * ref spoiler is removed even when the personality's own error text contains such a
 * token.
 */
export function stripFooterCarriedSpoiler(content: string, result: LLMGenerationResult): string {
  const info = result.errorInfo;
  if (info?.referenceId === undefined || info.referenceId.length === 0) {
    return content;
  }
  if (sanitizeFooterRefId(info.referenceId) !== info.referenceId) {
    return content;
  }
  return content.replace(` ${formatErrorSpoiler(info.category, info.referenceId)}`, '');
}
