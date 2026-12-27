/**
 * Zod schemas for /wallet API endpoints
 *
 * These schemas define the contract between api-gateway and bot-client.
 * BOTH services should import these to ensure type safety.
 *
 * Usage:
 * - Gateway: Use schema.parse(response) before sending
 * - Bot-client tests: Use factories from @tzurot/common-types/factories
 */

import { z } from 'zod';
import { AIProvider } from '../../constants/ai.js';

// ============================================================================
// Shared Sub-schemas
// ============================================================================

/** API provider enum as Zod schema */
const AIProviderSchema = z.nativeEnum(AIProvider);

/** Wallet key metadata (never includes actual key) */
export const WalletKeySchema = z.object({
  provider: AIProviderSchema,
  isActive: z.boolean(),
  createdAt: z.string(), // ISO date string
  lastValidatedAt: z.string().nullable(), // ISO date string or null
  /** True when the user opted this key out of Tzurot's pinned OpenRouter provider routing */
  providerRoutingOptOut: z.boolean(),
});

export type WalletKey = z.infer<typeof WalletKeySchema>;

// ============================================================================
// GET /wallet/list
// Returns list of user's configured API keys (metadata only)
// ============================================================================

export const ListWalletKeysResponseSchema = z.object({
  keys: z.array(WalletKeySchema),
  timestamp: z.string(), // ISO date string
});

export type ListWalletKeysResponse = z.infer<typeof ListWalletKeysResponseSchema>;

// ============================================================================
// DELETE /wallet/:provider
// Removes an API key for a provider
// ============================================================================

export const RemoveWalletKeyResponseSchema = z.object({
  success: z.literal(true),
  provider: AIProviderSchema,
  message: z.string(),
  timestamp: z.string(), // ISO date string
});

export type RemoveWalletKeyResponse = z.infer<typeof RemoveWalletKeyResponseSchema>;

// ============================================================================
// POST /wallet/test
// Tests a stored API key's validity
// ============================================================================

/**
 * Classification vocabulary shared with the gateway's per-provider key
 * validators (`apiKeyValidation/types.ts` aliases this type). The split that
 * matters to consumers: TIMEOUT and UNKNOWN mean the provider couldn't be
 * reached or answered abnormally (5xx, or transient 429 busy) — the key was
 * never actually judged — while the other codes (including ACCOUNT_PROBLEM,
 * a verdict on account billing/status) are verdicts about the key or account.
 */
export const WalletKeyValidationErrorCodeSchema = z.enum([
  'INVALID_KEY',
  'MISSING_PERMISSIONS',
  'QUOTA_EXCEEDED',
  'ACCOUNT_PROBLEM',
  'TIMEOUT',
  'UNKNOWN',
]);

export type WalletKeyValidationErrorCode = z.infer<typeof WalletKeyValidationErrorCodeSchema>;

export const TestWalletKeyResponseSchema = z.object({
  valid: z.boolean(),
  provider: AIProviderSchema,
  credits: z.number().optional(), // Available credits if valid and provider supports it
  error: z.string().optional(), // Error message if invalid
  errorCode: WalletKeyValidationErrorCodeSchema.optional(), // Classification when invalid
  timestamp: z.string(), // ISO date string
});

export type TestWalletKeyResponse = z.infer<typeof TestWalletKeyResponseSchema>;

// ============================================================================
// POST /wallet — store a validated API key
// ============================================================================

export const SetWalletKeyResponseSchema = z.object({
  success: z.literal(true),
  provider: AIProviderSchema,
  credits: z.number().optional(),
  timestamp: z.string(),
});

// ============================================================================
// PATCH /wallet/:provider/routing — toggle the provider-routing opt-out
// ============================================================================

export const SetWalletKeyRoutingResponseSchema = z.object({
  provider: AIProviderSchema,
  providerRoutingOptOut: z.boolean(),
});

// ============================================================================
// Input Schemas (request body validation)
// ============================================================================

/**
 * Schema for storing a new API key.
 */
export const SetWalletKeySchema = z.object({
  provider: AIProviderSchema,
  apiKey: z
    .string()
    .transform(s => s.trim())
    .pipe(z.string().min(1, 'apiKey is required')),
});

/**
 * Schema for testing a stored API key.
 */
export const TestWalletKeySchema = z.object({
  provider: AIProviderSchema,
});

/**
 * Schema for toggling a key's provider-routing opt-out. Strict so a stray
 * key in the body is rejected rather than silently ignored.
 */
export const SetWalletKeyRoutingSchema = z
  .object({
    optOut: z.boolean(),
  })
  .strict();
