/**
 * Named privacy modes over the existing fresh and incognito session keys.
 *
 * The two switches are the four named modes (SESSION_MODE_SWITCHES). A read of
 * them is one MGET and a write is one MULTI, so a turn never sees one switch
 * moved without the other: a torn read could answer Normal for a private turn.
 */

import type { ChainableCommander, Redis } from 'ioredis';
import type { z } from 'zod';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import type { SessionModeEntrySchema } from '@tzurot/common-types/schemas/api/memoryModes';
import {
  MEMORY_MODE_DURATIONS,
  type MemoryModeDuration,
  type MemoryModeSession,
  SESSION_MODE_SWITCHES,
  type SessionMode,
  sessionModeFor,
} from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  MAX_SESSIONS_PER_USER,
  buildSessionKey,
  parseSessionValue,
  scanSessionKeys,
} from './memoryModeSessionKeys.js';
import {
  type EndedMarkerReads,
  type TargetEndedMarkers,
  modeEndedKeysFor,
  parseModeEndedValue,
  queueModeEndedMarker,
} from './modeEndedStore.js';

const logger = createLogger('sessionModeStore');

export type SessionModeEntry = z.infer<typeof SessionModeEntrySchema>;

/** The fresh and incognito session of one target; null when its key is absent. */
export interface TargetSessions {
  fresh: MemoryModeSession | null;
  incognito: MemoryModeSession | null;
}

/** The character's own sessions and the global `all` sessions, read together. */
export interface SwitchReads {
  character: TargetSessions;
  all: TargetSessions;
}

export interface SetSessionModeResult {
  previousMode: SessionMode;
  entry: SessionModeEntry;
  effectiveMode: SessionMode;
}

/** The fresh and incognito key for one target, in that order. */
function keysFor(userId: string, target: string): [string, string] {
  return [
    buildSessionKey(REDIS_KEY_PREFIXES.FRESH, userId, target),
    buildSessionKey(REDIS_KEY_PREFIXES.INCOGNITO, userId, target),
  ];
}

function targetSessions(
  keys: [string, string],
  values: readonly (string | null | undefined)[],
  userId: string,
  target: string
): TargetSessions {
  const sessionAt = (index: 0 | 1): MemoryModeSession | null => {
    const value = values[index] ?? null;
    return value === null ? null : parseSessionValue(keys[index], value, userId, target);
  };
  return { fresh: sessionAt(0), incognito: sessionAt(1) };
}

/**
 * Read both switches for the character and for `all` in ONE MGET. When the
 * character is `all` only the two `all` keys are read.
 */
export async function readSwitches(
  redis: Redis,
  discordUserId: string,
  personalityId: string
): Promise<SwitchReads> {
  const allKeys = keysFor(discordUserId, 'all');
  if (personalityId === 'all') {
    const values = await redis.mget(allKeys);
    const all = targetSessions(allKeys, values, discordUserId, 'all');
    return { character: all, all };
  }

  const characterKeys = keysFor(discordUserId, personalityId);
  const values = await redis.mget([...characterKeys, ...allKeys]);
  return {
    character: targetSessions(characterKeys, values.slice(0, 2), discordUserId, personalityId),
    all: targetSessions(allKeys, values.slice(2), discordUserId, 'all'),
  };
}

function targetEndedMarkers(
  keys: [string, string],
  values: readonly (string | null | undefined)[]
): TargetEndedMarkers {
  return {
    fresh: parseModeEndedValue(keys[0], values[0]),
    incognito: parseModeEndedValue(keys[1], values[1]),
  };
}

/**
 * Read live switches and timed ended markers for a character and `'all'` in
 * ONE MGET, so expiry evaluation agrees with the turn's live privacy mode.
 */
export async function readSwitchesAndEndedMarkers(
  redis: Redis,
  discordUserId: string,
  personalityId: string
): Promise<{ live: SwitchReads; markers: EndedMarkerReads }> {
  const allKeys = keysFor(discordUserId, 'all');
  const allEndedKeys = modeEndedKeysFor(discordUserId, 'all');
  if (personalityId === 'all') {
    const values = await redis.mget([...allKeys, ...allEndedKeys]);
    const all = targetSessions(allKeys, values.slice(0, 2), discordUserId, 'all');
    const allMarkers = targetEndedMarkers(allEndedKeys, values.slice(2, 4));
    return {
      live: { character: all, all },
      markers: { character: allMarkers, all: allMarkers },
    };
  }

  const characterKeys = keysFor(discordUserId, personalityId);
  const characterEndedKeys = modeEndedKeysFor(discordUserId, personalityId);
  const values = await redis.mget([
    ...characterKeys,
    ...allKeys,
    ...characterEndedKeys,
    ...allEndedKeys,
  ]);
  return {
    live: {
      character: targetSessions(characterKeys, values.slice(0, 2), discordUserId, personalityId),
      all: targetSessions(allKeys, values.slice(2, 4), discordUserId, 'all'),
    },
    markers: {
      character: targetEndedMarkers(characterEndedKeys, values.slice(4, 6)),
      all: targetEndedMarkers(allEndedKeys, values.slice(6, 8)),
    },
  };
}

/** A switch is on when the character's session OR the `all` session is present. */
export function effectiveSwitches(reads: SwitchReads): { fresh: boolean; incognito: boolean } {
  return {
    fresh: reads.character.fresh !== null || reads.all.fresh !== null,
    incognito: reads.character.incognito !== null || reads.all.incognito !== null,
  };
}

/** The mode a target is in, given the sessions present for it. */
function modeOf(present: TargetSessions): SessionMode {
  return sessionModeFor({
    fresh: present.fresh !== null,
    incognito: present.incognito !== null,
  });
}

/**
 * The entry for one target. `expiresAt` is the earliest end among its present
 * keys (null when none ends); `nextMode` is the mode left once every key ending
 * then has gone.
 */
function entryFor(personalityId: string, present: TargetSessions): SessionModeEntry {
  const mode = modeOf(present);
  const endings = [present.fresh, present.incognito].flatMap(session =>
    session === null || session.expiresAt === null ? [] : [session.expiresAt]
  );
  if (endings.length === 0) {
    return { personalityId, mode, expiresAt: null, nextMode: null };
  }

  const expiresAt = endings.reduce((earliest, next) =>
    Date.parse(next) < Date.parse(earliest) ? next : earliest
  );
  const stillPresent = (session: MemoryModeSession | null): MemoryModeSession | null =>
    session === null || session.expiresAt === expiresAt ? null : session;
  const nextMode = modeOf({
    fresh: stillPresent(present.fresh),
    incognito: stillPresent(present.incognito),
  });
  return { personalityId, mode, expiresAt, nextMode };
}

/**
 * Set a named mode for one target in ONE MULTI: every key the mode needs is set
 * with the same session value and absolute expiry, and the other key is
 * deleted. Throws when the transaction is not applied or any command fails
 * (ioredis resolves exec() with per-command errors instead of rejecting).
 */
export async function setSessionMode(
  redis: Redis,
  discordUserId: string,
  personalityId: string,
  mode: SessionMode,
  duration: MemoryModeDuration | undefined
): Promise<SetSessionModeResult> {
  // previousMode and effectiveMode come from a read made before the write, so a
  // concurrent change can make them stale; turns are unaffected because they
  // read the keys themselves.
  const before = await readSwitches(redis, discordUserId, personalityId);
  const previousMode = modeOf(before.character);

  const switches = SESSION_MODE_SWITCHES[mode];
  const durationKey: MemoryModeDuration = duration ?? 'forever';
  const ttlMs = MEMORY_MODE_DURATIONS[durationKey];
  const now = new Date();
  const expiresAt = ttlMs === null ? null : new Date(now.getTime() + ttlMs).toISOString();
  const session: MemoryModeSession = {
    userId: discordUserId,
    personalityId,
    enabledAt: now.toISOString(),
    expiresAt,
    duration: durationKey,
  };
  const value = JSON.stringify(session);

  const [freshKey, incognitoKey] = keysFor(discordUserId, personalityId);
  const [freshEndedKey, incognitoEndedKey] = modeEndedKeysFor(discordUserId, personalityId);
  // MULTI is not a rollback: if a SET fails while running, a queued DEL still
  // applies. A rejected expiry would do that; `expiresAt` is always now plus a
  // fixed duration. Out of memory is refused before anything runs.
  const tx = redis.multi();
  queueSwitch(tx, freshKey, switches.fresh ? value : null, expiresAt);
  queueSwitch(tx, incognitoKey, switches.incognito ? value : null, expiresAt);
  queueModeEndedMarker(tx, freshEndedKey, switches.fresh ? expiresAt : null);
  queueModeEndedMarker(tx, incognitoEndedKey, switches.incognito ? expiresAt : null);
  const replies = await tx.exec();
  if (replies === null) {
    throw new Error('Memory mode write was not applied');
  }
  for (const [error] of replies) {
    if (error) {
      throw error;
    }
  }

  const written: TargetSessions = {
    fresh: switches.fresh ? session : null,
    incognito: switches.incognito ? session : null,
  };
  const entry = entryFor(personalityId, written);
  const effectiveMode =
    personalityId === 'all'
      ? entry.mode
      : sessionModeFor(effectiveSwitches({ character: written, all: before.all }));

  logger.debug({ discordUserId, personalityId, mode, previousMode }, 'Memory mode set');
  return { previousMode, entry, effectiveMode };
}

/** SET with an absolute expiry, or DEL when this switch is off for the mode. */
function queueSwitch(
  tx: ChainableCommander,
  key: string,
  value: string | null,
  expiresAt: string | null
): void {
  if (value === null) {
    tx.del(key);
  } else if (expiresAt === null) {
    tx.set(key, value);
  } else {
    tx.set(key, value, 'PXAT', Date.parse(expiresAt));
  }
}

/**
 * Every target with a present fresh or incognito key, one entry each, in one
 * MGET. Each prefix is bounded to MAX_SESSIONS_PER_USER keys.
 */
export async function listSessionModes(
  redis: Redis,
  discordUserId: string
): Promise<SessionModeEntry[]> {
  const freshKeys = await scanSessionKeys(redis, `${REDIS_KEY_PREFIXES.FRESH}${discordUserId}:*`);
  const incognitoKeys = await scanSessionKeys(
    redis,
    `${REDIS_KEY_PREFIXES.INCOGNITO}${discordUserId}:*`
  );
  const freshBounded = boundKeys(freshKeys, 'fresh', discordUserId);
  const incognitoBounded = boundKeys(incognitoKeys, 'incognito', discordUserId);
  const keys = [...freshBounded, ...incognitoBounded];
  if (keys.length === 0) {
    return [];
  }

  const values = await redis.mget(keys);
  const byTarget = new Map<string, TargetSessions>();
  keys.forEach((key, index) => {
    const isFresh = index < freshBounded.length;
    const prefix = isFresh ? REDIS_KEY_PREFIXES.FRESH : REDIS_KEY_PREFIXES.INCOGNITO;
    const target = key.slice(prefix.length + discordUserId.length + 1);
    const value = values[index] ?? null;
    if (value === null) {
      return;
    }
    const session = parseSessionValue(key, value, discordUserId, target);
    const current = byTarget.get(target) ?? { fresh: null, incognito: null };
    byTarget.set(
      target,
      isFresh ? { ...current, fresh: session } : { ...current, incognito: session }
    );
  });

  return [...byTarget].map(([target, present]) => entryFor(target, present));
}

/**
 * The entries that apply to one character, read with ONE readSwitches call so
 * they agree with what the arrival read applies. Entries in `normal` are left
 * out. For `all` only the global entry is returned.
 */
export async function readSessionModes(
  redis: Redis,
  discordUserId: string,
  personalityId: string
): Promise<{ sessions: SessionModeEntry[]; effectiveMode: SessionMode }> {
  const reads = await readSwitches(redis, discordUserId, personalityId);
  const targets: [string, TargetSessions][] =
    personalityId === 'all'
      ? [['all', reads.all]]
      : [
          [personalityId, reads.character],
          ['all', reads.all],
        ];
  const sessions = targets
    .map(([target, present]) => entryFor(target, present))
    .filter(entry => entry.mode !== 'normal');
  return { sessions, effectiveMode: sessionModeFor(effectiveSwitches(reads)) };
}

function boundKeys(keys: string[], mode: 'fresh' | 'incognito', discordUserId: string): string[] {
  if (keys.length > MAX_SESSIONS_PER_USER) {
    logger.warn(
      { mode, discordUserId, total: keys.length, fetched: MAX_SESSIONS_PER_USER },
      'User has excessive sessions - truncating'
    );
  }
  return keys.slice(0, MAX_SESSIONS_PER_USER);
}
