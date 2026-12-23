/**
 * The incognito fields a persisted assistant turn carries, read from a job
 * result's metadata: the worker reports whether the turn ran incognito and how
 * (`summon` or `session`). The kind is only meaningful beside `incognito: true`.
 */

import {
  TURN_MODE_ALL_OFF,
  type IncognitoKind,
  type TurnMode,
} from '@tzurot/common-types/types/schemas/message';

export interface IncognitoFields {
  incognito?: boolean;
  incognitoKind?: IncognitoKind;
}

export function incognitoFields(
  metadata: { incognitoModeActive?: boolean; incognitoKind?: IncognitoKind } | undefined
): IncognitoFields {
  if (typeof metadata?.incognitoModeActive !== 'boolean') {
    return {};
  }
  return {
    incognito: metadata.incognitoModeActive,
    ...(metadata.incognitoModeActive && metadata.incognitoKind !== undefined
      ? { incognitoKind: metadata.incognitoKind }
      : {}),
  };
}

/**
 * The mode a summoned turn's rows record. An anonymous summon is all off
 * whatever the gateway sent (its resolver always answers `knowsYou`). For any
 * other turn the gateway's mode stands, and an absent mode stays absent.
 */
export function summonRowMode(
  incognito: boolean,
  turnMode: TurnMode | undefined
): TurnMode | undefined {
  return incognito ? { ...TURN_MODE_ALL_OFF } : turnMode;
}

/** A history row's metadata fields for one turn: its mode and its old marks. */
export interface RowModeFields extends IncognitoFields {
  turnMode?: TurnMode;
}

/**
 * What a persisted turn row carries. `turnMode` is the context's mode, omitted
 * when undefined; it is never defaulted. The old marks come from the result
 * when it has an opinion (`incognitoModeActive` is a boolean). When it has
 * none and the context's mode leaves no trace, the marks are `incognito: true`,
 * kind `session` when the mode knows the user and `summon` otherwise.
 */
export function rowModeFields(
  turnMode: TurnMode | undefined,
  metadata: { incognitoModeActive?: boolean; incognitoKind?: IncognitoKind } | undefined
): RowModeFields {
  const marks: IncognitoFields =
    typeof metadata?.incognitoModeActive === 'boolean'
      ? incognitoFields(metadata)
      : turnMode !== undefined && !turnMode.leavesTrace
        ? { incognito: true, incognitoKind: turnMode.knowsYou ? 'session' : 'summon' }
        : {};
  return {
    ...marks,
    ...(turnMode !== undefined && { turnMode }),
  };
}
