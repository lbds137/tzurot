/**
 * One metadata fixture list shared by the resolver test and the predicate
 * parity test, so the resolver and both database predicates are held to the
 * same rows. `included` and `resolved` are written literally, never derived.
 */

import type { TurnMode } from '../../types/schemas/message.js';

/** Marks a fixture whose column is SQL NULL, as opposed to the JSON value null. */
export const SQL_NULL = Symbol('sql-null');

export interface StoredTurnModeFixture {
  name: string;
  metadata: unknown;
  /** Whether the database predicates keep the row. */
  included: boolean;
  resolved: TurnMode | null;
}

const ALL_ON: TurnMode = { usesPast: true, leavesTrace: true, knowsYou: true };
const ALL_OFF: TurnMode = { usesPast: false, leavesTrace: false, knowsYou: false };
const NO_TRACE: TurnMode = { usesPast: true, leavesTrace: false, knowsYou: true };

function row(
  name: string,
  metadata: unknown,
  included: boolean,
  resolved: TurnMode | null
): StoredTurnModeFixture {
  return { name, metadata, included, resolved };
}

export const STORED_TURN_MODE_FIXTURES: readonly StoredTurnModeFixture[] = [
  row('SQL NULL column', SQL_NULL, true, null),
  row('JSON null metadata', null, true, null),
  row('array metadata', [{ incognito: true }], true, null),
  row('string metadata', 'incognito', true, null),
  row('empty object', {}, true, null),
  row('incognito false', { incognito: false }, true, ALL_ON),
  row('incognito null', { incognito: null }, true, null),
  row('incognito string false', { incognito: 'false' }, true, null),
  row('incognito number', { incognito: 1 }, true, null),
  row('incognito summon', { incognito: true, incognitoKind: 'summon' }, false, ALL_OFF),
  row('incognito session', { incognito: true, incognitoKind: 'session' }, false, NO_TRACE),
  row('incognito without a kind', { incognito: true }, false, ALL_OFF),
  row(
    'incognito with an unrecognised kind',
    { incognito: true, incognitoKind: 'x' },
    false,
    ALL_OFF
  ),
  row('incognito string true', { incognito: 'true' }, false, ALL_OFF),
  row('turnMode all on', { turnMode: ALL_ON }, true, ALL_ON),
  row('turnMode leavesTrace false', { turnMode: NO_TRACE }, false, NO_TRACE),
  row(
    'turnMode usesPast false, leavesTrace true',
    { turnMode: { usesPast: false, leavesTrace: true, knowsYou: true } },
    true,
    { usesPast: false, leavesTrace: true, knowsYou: true }
  ),
  row('turnMode with an extra key', { turnMode: { ...ALL_ON, extra: 'x' } }, true, ALL_ON),
  row('turnMode JSON null', { turnMode: null }, false, ALL_OFF),
  row('turnMode string', { turnMode: 'x' }, false, ALL_OFF),
  row('turnMode array', { turnMode: [ALL_ON] }, false, ALL_OFF),
  row('turnMode empty object', { turnMode: {} }, false, ALL_OFF),
  row('turnMode with only leavesTrace', { turnMode: { leavesTrace: true } }, false, ALL_OFF),
  row(
    'turnMode with a string leavesTrace',
    { turnMode: { leavesTrace: 'true', usesPast: true, knowsYou: true } },
    false,
    ALL_OFF
  ),
  row(
    'turnMode with a string usesPast',
    { turnMode: { leavesTrace: true, usesPast: 'true', knowsYou: true } },
    false,
    ALL_OFF
  ),
  row(
    'turnMode with a string knowsYou',
    { turnMode: { leavesTrace: true, usesPast: true, knowsYou: 'true' } },
    false,
    ALL_OFF
  ),
  row(
    'turnMode all on beside incognito true',
    { turnMode: ALL_ON, incognito: true },
    false,
    ALL_OFF
  ),
  row(
    'turnMode all on beside incognito string true',
    { turnMode: ALL_ON, incognito: 'true' },
    false,
    ALL_OFF
  ),
  row(
    'turnMode leavesTrace false beside incognito false',
    { turnMode: NO_TRACE, incognito: false },
    false,
    NO_TRACE
  ),
];
