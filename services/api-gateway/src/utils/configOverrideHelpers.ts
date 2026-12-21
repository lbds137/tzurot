/**
 * Config Override Helpers
 *
 * Shared utilities for config cascade override routes. These patterns are
 * repeated across user config-overrides, personality config-overrides,
 * channel config-overrides, and model-override routes.
 */

import type { Request, Response } from 'express';
import type { ConfigOverrideSource } from '@tzurot/common-types/schemas/api/configOverrides';
import { Prisma } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { mergeConfigOverrides } from './configOverrideMerge.js';
import { sendError } from './responseHelpers.js';
import { ErrorResponses } from './errorResponses.js';
import { getRequiredParam } from './requestParams.js';

const logger = createLogger('configOverrideHelpers');

// ============================================================================
// Cache Invalidation
// ============================================================================

/**
 * Publish a cache invalidation event, swallowing errors.
 * If pub/sub fails, caches expire via TTL for eventual consistency.
 *
 * Uses warn level (not error) because TTL provides the safety net — a failed
 * pub/sub notification is a degraded-latency event, not a data correctness issue.
 *
 * @param fn - The invalidation function to call (e.g., service.invalidateUser)
 *             Pass undefined to skip invalidation (service not available).
 * @param context - Optional structured context for the log entry (e.g., { discordUserId })
 */
export async function tryInvalidateCache(
  fn: (() => Promise<void>) | undefined,
  context?: Record<string, unknown>
): Promise<void> {
  if (fn === undefined) {
    return;
  }
  try {
    await fn();
  } catch (error) {
    logger.warn({ err: error, ...context }, 'Failed to publish cache invalidation');
  }
}

// ============================================================================
// Config Override Merge
// ============================================================================

/** Result of merging config overrides. Either the merged JSON value or null if error was sent. */
export interface MergeOverridesResult {
  /** The merged value (null means "clear all overrides"), or undefined if validation failed. */
  merged: Record<string, unknown> | null | undefined;
  /** Prisma-safe JSON value. Only defined when merged is not undefined. */
  prismaValue: Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined;
}

/**
 * Validate request body, merge config overrides, and convert to Prisma-safe value.
 *
 * Sends error response and returns `{ merged: undefined }` if:
 * - Body is not a JSON object
 * - Merged result is 'invalid' (schema validation failed)
 * - Merged result is 'disallowed' (value not permitted at the given cascade tier)
 *
 * @returns merged value + Prisma-safe value, or undefined merged if error was sent
 */
export function mergeAndValidateOverrides(
  currentConfig: unknown,
  body: unknown,
  res: Response,
  tier: ConfigOverrideSource
): MergeOverridesResult {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    sendError(res, ErrorResponses.validationError('Request body must be a JSON object'));
    return { merged: undefined, prismaValue: undefined };
  }

  const input = body as Record<string, unknown>;
  const merged = mergeConfigOverrides(currentConfig, input, tier);

  if (merged === 'invalid') {
    sendError(res, ErrorResponses.validationError('Invalid config format'));
    return { merged: undefined, prismaValue: undefined };
  }

  if (merged === 'disallowed') {
    sendError(
      res,
      ErrorResponses.validationError(
        'Cross-channel history and shared memories can only be enabled in user settings'
      )
    );
    return { merged: undefined, prismaValue: undefined };
  }

  const prismaValue = merged === null ? Prisma.JsonNull : (merged as Prisma.InputJsonValue);
  return { merged, prismaValue };
}

// ============================================================================
// Route preambles
// ============================================================================

/** Shared personality-id shape check: canonical UUID form. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * UUID-validate an already-extracted personality id value, sending a
 * validation error on a malformed id. Returns null after sending (callers
 * early-return on null). Split out from {@link getValidatedPersonalityId} so
 * a caller holding a manifest-parsed `params.personalityId` (already
 * guaranteed to be a string) can validate its shape without going through
 * `req.params` again.
 */
export function validatePersonalityIdValue(personalityId: string, res: Response): string | null {
  if (!UUID_PATTERN.test(personalityId)) {
    sendError(res, ErrorResponses.validationError('Invalid personalityId format'));
    return null;
  }
  return personalityId;
}

/**
 * Extract and UUID-validate the `:personalityId` route param, sending a
 * validation error on a malformed id. Returns null after sending (callers
 * early-return on null).
 */
export function getValidatedPersonalityId(req: Request, res: Response): string | null {
  const personalityId = getRequiredParam(req.params.personalityId, 'personalityId');
  return validatePersonalityIdValue(personalityId, res);
}
