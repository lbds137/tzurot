/**
 * Timed privacy-mode ended markers.
 *
 * Key pattern: `mode-ended:{discordUserId}:{personalityId|all}:{fresh|incognito}`
 * Value: JSON `{ endsAt: <ISO> }`, TTL = session duration + 24h.
 *
 * Markers are written/deleted alongside live mode keys (in the same MULTI for
 * `setSessionMode`), evaluated on `routing-context` arrival reads, and
 * compare-and-deleted on post-delivery ack so a late ack for an older expiry
 * never deletes a newer timed session's marker.
 */

import type { ChainableCommander, Redis } from 'ioredis';
import { z } from 'zod';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import {
  MODE_ENDED_RETENTION_MS,
  type ModeEndedMarkerRef,
  type ModeEndedNotice,
  type ModeEndedSwitch,
  sessionModeFor,
} from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { MAX_SESSIONS_PER_USER, scanSessionKeys } from './memoryModeSessionKeys.js';

const logger = createLogger('modeEndedStore');

const ModeEndedValueSchema = z.object({
  endsAt: z.string().datetime(),
});

/** Ended-marker values for one target's two switches (`null` when absent/unreadable). */
export interface TargetEndedMarkers {
  fresh: string | null;
  incognito: string | null;
}

/** Ended-marker reads for a character and for `'all'`. */
export interface EndedMarkerReads {
  character: TargetEndedMarkers;
  all: TargetEndedMarkers;
}

/** Atomic compare-and-delete: only deletes the marker if its value still matches. */
const CAS_DELETE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** Build the Redis key for one `(user, target, switch)` ended marker. */
export function buildModeEndedKey(
  discordUserId: string,
  target: string,
  switchName: ModeEndedSwitch
): string {
  return `${REDIS_KEY_PREFIXES.MODE_ENDED}${discordUserId}:${target}:${switchName}`;
}

/** Build the `[fresh, incognito]` ended-marker keys for one target. */
export function modeEndedKeysFor(discordUserId: string, target: string): [string, string] {
  return [
    buildModeEndedKey(discordUserId, target, 'fresh'),
    buildModeEndedKey(discordUserId, target, 'incognito'),
  ];
}

/** Serialize an ended-marker value deterministically for storage and CAS ack. */
export function serializeModeEndedValue(endsAt: string): string {
  return JSON.stringify({ endsAt });
}

/** Parse one ended-marker value; logs and returns null when absent or unreadable. */
export function parseModeEndedValue(key: string, raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  try {
    const parsed = ModeEndedValueSchema.safeParse(JSON.parse(raw) as unknown);
    if (!parsed.success) {
      logger.warn({ key }, 'Unreadable mode-ended marker value; ignoring');
      return null;
    }
    return parsed.data.endsAt;
  } catch (error) {
    logger.warn({ err: error, key }, 'Unreadable mode-ended marker value; ignoring');
    return null;
  }
}

/**
 * Queue a marker write (timed mode) or delete (manual clear / forever / drop)
 * inside the caller's Redis MULTI.
 *
 * Manual clearing is deliberately per-target: clearing `'all'` deletes only
 * `'all'` markers so still-active per-character sessions keep their future
 * ended markers atomically (avoiding a non-atomic SCAN+read+filter on write).
 * Any earlier expired character marker that was suppressed while `'all'` was
 * active still emits an accurate character-ended line on the next reply.
 */
export function queueModeEndedMarker(
  tx: ChainableCommander,
  key: string,
  expiresAt: string | null
): void {
  if (expiresAt === null) {
    tx.del(key);
    return;
  }
  const endsAtMs = Date.parse(expiresAt);
  tx.set(key, serializeModeEndedValue(expiresAt), 'PXAT', endsAtMs + MODE_ENDED_RETENTION_MS);
}

/**
 * Pick the marker that represents the shown ended transition (latest end;
 * character wins ties). Both `scope` and `endedAt` come from this winner so
 * the displayed scope and timestamp always agree, even when `'all'` and
 * character markers expire in the same gap between replies.
 */
function pickWinner(dropped: readonly ModeEndedMarkerRef[]): ModeEndedMarkerRef {
  return dropped.reduce((best, next) => {
    const bestMs = Date.parse(best.endsAt);
    const nextMs = Date.parse(next.endsAt);
    if (nextMs > bestMs) {
      return next;
    }
    if (nextMs === bestMs && best.target === 'all' && next.target !== 'all') {
      return next;
    }
    return best;
  });
}

/** Build the discriminated `ModeEndedNotice` for a valid `(previousMode, currentMode)` drop. */
function buildTransitionNotice(
  previousMode: ReturnType<typeof sessionModeFor>,
  currentMode: ReturnType<typeof sessionModeFor>,
  common: Pick<ModeEndedNotice, 'scope' | 'endedAt' | 'ackMarkers'>
): ModeEndedNotice | undefined {
  if (
    previousMode === 'incognito' &&
    (currentMode === 'normal' || currentMode === 'offRecord' || currentMode === 'fresh')
  ) {
    return { endedMode: 'incognito', remainingMode: currentMode, ...common };
  }
  if (previousMode === 'offRecord' && currentMode === 'normal') {
    return { endedMode: 'offRecord', remainingMode: 'normal', ...common };
  }
  if (previousMode === 'fresh' && currentMode === 'normal') {
    return { endedMode: 'fresh', remainingMode: 'normal', ...common };
  }
  return undefined;
}

/**
 * Evaluate whether an expired privacy-mode marker should emit an ended notice
 * on this turn. Only considers expired markers whose switch is currently off.
 */
export function evaluateEndedMode(params: {
  active: { fresh: boolean; incognito: boolean };
  markers: EndedMarkerReads;
  personalityId: string;
  nowMs: number;
}): ModeEndedNotice | undefined {
  const { active, markers, personalityId, nowMs } = params;

  const candidates: ModeEndedMarkerRef[] = [];
  const consider = (target: string, switchName: ModeEndedSwitch, endsAt: string | null): void => {
    if (endsAt === null || active[switchName]) {
      return;
    }
    const endsAtMs = Date.parse(endsAt);
    if (Number.isFinite(endsAtMs) && endsAtMs <= nowMs) {
      candidates.push({ target, switchName, endsAt });
    }
  };

  if (personalityId !== 'all') {
    consider(personalityId, 'fresh', markers.character.fresh);
    consider(personalityId, 'incognito', markers.character.incognito);
  }
  consider('all', 'fresh', markers.all.fresh);
  consider('all', 'incognito', markers.all.incognito);

  if (candidates.length === 0) {
    return undefined;
  }

  const droppedFresh = candidates.some(marker => marker.switchName === 'fresh');
  const droppedIncognito = candidates.some(marker => marker.switchName === 'incognito');
  const previousMode = sessionModeFor({
    fresh: active.fresh || droppedFresh,
    incognito: active.incognito || droppedIncognito,
  });
  const currentMode = sessionModeFor(active);
  const winner = pickWinner(candidates);

  return buildTransitionNotice(previousMode, currentMode, {
    scope: winner.target === 'all' ? 'all' : 'character',
    endedAt: winner.endsAt,
    ackMarkers: candidates,
  });
}

/** Compare-and-delete each acknowledged marker version; returns total keys deleted. */
export async function ackModeEndedMarkers(
  redis: Redis,
  discordUserId: string,
  markers: readonly ModeEndedMarkerRef[]
): Promise<number> {
  let deleted = 0;
  for (const marker of markers) {
    const key = buildModeEndedKey(discordUserId, marker.target, marker.switchName);
    const result = await redis.eval(CAS_DELETE_LUA, 1, key, serializeModeEndedValue(marker.endsAt));
    if (Number(result) > 0) {
      deleted += 1;
    }
  }
  return deleted;
}

/** Sweep all `mode-ended:{discordUserId}:*` keys on account erasure. */
export async function clearAllModeEndedMarkers(
  redis: Redis,
  discordUserId: string
): Promise<number> {
  const maxKeys = MAX_SESSIONS_PER_USER * 2;
  const pattern = `${REDIS_KEY_PREFIXES.MODE_ENDED}${discordUserId}:*`;
  const allKeys = await scanSessionKeys(redis, pattern);
  if (allKeys.length === 0) {
    return 0;
  }

  const keys = allKeys.slice(0, maxKeys);
  if (allKeys.length > maxKeys) {
    logger.warn(
      { discordUserId, total: allKeys.length, deleting: keys.length },
      'User has excessive mode-ended markers - only deleting first batch'
    );
  }

  const deleted = await redis.del(...keys);
  logger.info({ discordUserId, count: deleted }, 'All mode-ended markers cleared');
  return deleted;
}
