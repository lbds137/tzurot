/**
 * Memory Mode Types
 *
 * Shared session machinery for the memory privacy modes. Each mode is two
 * stored Redis-TTL switches keyed per (user, personality-or-'all'), so a
 * user has two switches and sees four named modes (see SESSION_MODES):
 *
 * - Incognito switch: memory WRITING disabled — nothing new is saved.
 * - Fresh switch: memory READING disabled — the character replies without
 *   using its long-term memories, the recent-days recap or history from
 *   other channels; nothing is deleted.
 */

import { z } from 'zod';

/**
 * Duration options for a memory-mode session
 */
export const MEMORY_MODE_DURATIONS = {
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  forever: null, // No expiration, must manually disable
} as const;

export type MemoryModeDuration = keyof typeof MEMORY_MODE_DURATIONS;

/**
 * Memory-mode session stored in Redis
 * Key pattern: {prefix}{userId}:{personalityId} or {prefix}{userId}:all
 */
export interface MemoryModeSession {
  /** User who enabled the mode */
  userId: string;
  /** Personality ID (UUID) or 'all' for a global session */
  personalityId: string;
  /** When the mode was enabled */
  enabledAt: string; // ISO date string
  /** When the session expires (null = forever/until manually disabled) */
  expiresAt: string | null; // ISO date string
  /** Duration string used (for display) */
  duration: MemoryModeDuration;
}

/**
 * Zod schema for a memory-mode session
 */
export const MemoryModeSessionSchema = z.object({
  userId: z.string(),
  personalityId: z.union([z.string(), z.literal('all')]),
  enabledAt: z.string(),
  expiresAt: z.string().nullable(),
  duration: z.enum(['30m', '1h', '4h', 'forever']),
});

export const EnableMemoryModeRequestSchema = z.object({
  personalityId: z.union([z.string().uuid(), z.literal('all')]),
  duration: z.enum(['30m', '1h', '4h', 'forever']),
});

export const DisableMemoryModeRequestSchema = z.object({
  personalityId: z.union([z.string().uuid(), z.literal('all')]),
});

/**
 * Response for a memory-mode status check
 */
export interface MemoryModeStatusResponse {
  /** Whether the mode is active */
  active: boolean;
  /** Active sessions (may be multiple if per-personality) */
  sessions: MemoryModeSession[];
}

export const IncognitoForgetRequestSchema = z.object({
  personalityId: z.union([z.string().uuid(), z.literal('all')]),
  timeframe: z.enum(['5m', '15m', '1h']),
});

/**
 * Duration label for human-readable display
 * Centralized utility to ensure consistent messaging across services
 */
export function getDurationLabel(duration: MemoryModeDuration): string {
  switch (duration) {
    case '30m':
      return '30 minutes';
    case '1h':
      return '1 hour';
    case '4h':
      return '4 hours';
    case 'forever':
      return 'until manually disabled';
  }
}

/** The four named privacy modes a user picks with one command. */
export const SESSION_MODES = ['normal', 'fresh', 'offRecord', 'incognito'] as const;

/** One of the four named privacy modes. */
export type SessionMode = (typeof SESSION_MODES)[number];

/** Which of the two Redis switches each named mode turns on. */
export const SESSION_MODE_SWITCHES: Record<SessionMode, { fresh: boolean; incognito: boolean }> = {
  normal: { fresh: false, incognito: false },
  fresh: { fresh: true, incognito: false },
  offRecord: { fresh: false, incognito: true },
  incognito: { fresh: true, incognito: true },
};

/** Display name for each named mode, as shown to the user. */
export const SESSION_MODE_LABELS: Record<SessionMode, string> = {
  normal: 'Normal',
  fresh: 'Fresh',
  offRecord: 'Off the record',
  incognito: 'Incognito',
};

/**
 * Display name for a turn with no persona, no memories and nothing kept. Not a
 * session mode: only a summon chosen as a stranger runs this way.
 */
export const STRANGER_LABEL = 'Stranger';

/** The named mode for a pair of switches; the inverse of SESSION_MODE_SWITCHES. */
export function sessionModeFor(switches: { fresh: boolean; incognito: boolean }): SessionMode {
  if (switches.fresh) {
    return switches.incognito ? 'incognito' : 'fresh';
  }
  return switches.incognito ? 'offRecord' : 'normal';
}

/** A character's id (a UUID) or the global `all` target. */
export const SessionPersonalityIdSchema = z.union([z.string().uuid(), z.literal('all')]);

/**
 * Request body for setting a named mode on one character or on `all`.
 * `duration` is required for every mode except `normal`; one sent with
 * `normal` is ignored.
 */
export const SetSessionModeRequestSchema = z
  .object({
    personalityId: SessionPersonalityIdSchema,
    mode: z.enum(SESSION_MODES),
    duration: z.enum(['30m', '1h', '4h', 'forever']).optional(),
  })
  .refine(request => request.mode === 'normal' || request.duration !== undefined, {
    message: 'duration is required unless mode is normal',
    path: ['duration'],
  });

/** How long a timed privacy-mode ended marker lives past the session's end (24h). */
export const MODE_ENDED_RETENTION_SECONDS = 24 * 60 * 60;
export const MODE_ENDED_RETENTION_MS = MODE_ENDED_RETENTION_SECONDS * 1000;

/** The two underlying switches that can emit a timed ended marker. */
export const ModeEndedSwitchSchema = z.enum(['fresh', 'incognito']);
export type ModeEndedSwitch = z.infer<typeof ModeEndedSwitchSchema>;

/** Identifies one ended marker for compare-and-delete acknowledgement. */
export const ModeEndedMarkerRefSchema = z.object({
  target: SessionPersonalityIdSchema,
  switchName: ModeEndedSwitchSchema,
  endsAt: z.string().datetime(),
});
export type ModeEndedMarkerRef = z.infer<typeof ModeEndedMarkerRefSchema>;

/** Most ended-mode markers one notice or ack request may carry (char + all × 2 switches). */
export const MODE_ENDED_ACK_MAX_MARKERS = 4;

const ModeEndedNoticeCommonFields = {
  scope: z.enum(['character', 'all']),
  endedAt: z.string().datetime(),
  ackMarkers: z.array(ModeEndedMarkerRefSchema).min(1).max(MODE_ENDED_ACK_MAX_MARKERS),
};

/**
 * One-time ended privacy-mode notice carried on `routing-context` and bot-client
 * job contexts (never on `LLMGenerationResult`). Enforces only the five valid
 * `(endedMode, remainingMode)` transitions.
 */
export const ModeEndedNoticeSchema = z.discriminatedUnion('endedMode', [
  z.object({
    endedMode: z.literal('incognito'),
    remainingMode: z.enum(['normal', 'offRecord', 'fresh']),
    ...ModeEndedNoticeCommonFields,
  }),
  z.object({
    endedMode: z.literal('offRecord'),
    remainingMode: z.literal('normal'),
    ...ModeEndedNoticeCommonFields,
  }),
  z.object({
    endedMode: z.literal('fresh'),
    remainingMode: z.literal('normal'),
    ...ModeEndedNoticeCommonFields,
  }),
]);
export type ModeEndedNotice = z.infer<typeof ModeEndedNoticeSchema>;
