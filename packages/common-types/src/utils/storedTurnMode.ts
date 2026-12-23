/**
 * The one reader of a stored `conversation_history` row's turn mode, combining
 * the `turnMode` field with the older `incognito` / `incognitoKind` marks.
 * `services/storedTurnModeSql.ts` states the include / exclude rule of this
 * resolver as database predicates.
 */

import { TURN_MODE_ALL_OFF, turnModeSchema, type TurnMode } from '../types/schemas/message.js';

/** The opinion of the old marks, or null when they give none. */
function fromOldMarks(metadata: Record<string, unknown>): TurnMode | null {
  // The string form counts because the SQL `->>` operator reads it as 'true'.
  if (metadata.incognito === true || metadata.incognito === 'true') {
    return metadata.incognitoKind === 'session'
      ? { usesPast: true, leavesTrace: false, knowsYou: true }
      : { ...TURN_MODE_ALL_OFF };
  }
  if (metadata.incognito === false) {
    return { usesPast: true, leavesTrace: true, knowsYou: true };
  }
  return null;
}

/** The opinion of the `turnMode` field, or null when the key is absent. */
function fromTurnMode(metadata: Record<string, unknown>): TurnMode | null {
  if (metadata.turnMode === undefined) {
    return null;
  }
  const parsed = turnModeSchema.safeParse(metadata.turnMode);
  return parsed.success ? parsed.data : { ...TURN_MODE_ALL_OFF };
}

/** The stricter of two modes, field by field. */
export function stricterTurnMode(a: TurnMode, b: TurnMode): TurnMode {
  return {
    usesPast: a.usesPast && b.usesPast,
    leavesTrace: a.leavesTrace && b.leavesTrace,
    knowsYou: a.knowsYou && b.knowsYou,
  };
}

/** True when the row's resolved mode leaves no trace; an unknown (null) mode is not one. */
export function leavesNoTrace(metadata: unknown): boolean {
  return resolveStoredTurnMode(metadata)?.leavesTrace === false;
}

/**
 * Resolve a row's `messageMetadata` to its turn mode.
 *
 * - `turnMode`: a valid value is itself; a present but malformed value (JSON
 *   null included) is all off; an absent key gives no opinion.
 * - `incognito: true` (or `"true"`) is `session` = keeps past and persona but
 *   leaves no trace elsewhere, any other or no kind = all off;
 *   `incognito: false` is all on; anything else gives no opinion.
 *
 * When both give an opinion the STRICTER one wins (`stricterTurnMode`), rather
 * than `turnMode` taking precedence: two writers patch only the old marks onto
 * rows that may already carry `turnMode` (`RETROACTIVE_INCOGNITO_PATCH`, and
 * `markTriggerUserRowsIncognito` through `incognitoMetadata`).
 *
 * `incognito: false` recorded only the trace question, so an old fresh-mode
 * turn is not recognisable from it.
 *
 * Returns null when neither gives an opinion, or the metadata is not an
 * object. Null means unknown; callers must not read it as a normal turn.
 */
export function resolveStoredTurnMode(metadata: unknown): TurnMode | null {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return null;
  }
  const record = metadata as Record<string, unknown>;
  const oldMarks = fromOldMarks(record);
  const stored = fromTurnMode(record);
  if (oldMarks === null || stored === null) {
    return oldMarks ?? stored;
  }
  return stricterTurnMode(oldMarks, stored);
}
