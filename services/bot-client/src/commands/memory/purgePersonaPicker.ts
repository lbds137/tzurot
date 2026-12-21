/**
 * Purge persona picker + footer scope state.
 *
 * A user who owns several personas chooses, before the destructive warning,
 * whether /memory purge covers one persona or all of them. Two pieces of
 * state need to survive restarts without server-side sessions:
 *
 * - The picker select's customId carries only the personalityId
 *   (`memory::purge-persona::<personalityId>`); the chosen persona rides the
 *   select VALUE.
 * - The chosen scope rides the warning embed footer
 *   (`Character: <name> · Scope: <personaId|all>`), because the destructive
 *   customId already spends ~80 of Discord's 100 characters on the
 *   personalityId and cannot carry a second UUID.
 *
 * A footer with no Scope segment means "all" (the single-persona path and
 * prompts rendered before the picker existed).
 */

import { defineCustomIdFamily, seg } from '../../utils/customIdFamily.js';
import { buildBrowseSelectMenu } from '../../utils/browse/selectMenuBuilder.js';

/** Footer marker that encodes the character display name on the warning embed. */
export const FOOTER_PREFIX = 'Character: ';

const purgePersonaFamily = defineCustomIdFamily('memory', {
  'purge-persona': [seg.str('personalityId')],
});

/** Select option value meaning "every persona". */
export const SCOPE_ALL = 'all';

/** Discord caps a select menu at 25 options; one slot is reserved for "all". */
export const MAX_PERSONA_OPTIONS = 24;

/** One persona the caller owns with live memories for the chosen character. */
export interface PurgePersonaOption {
  personaId: string;
  name: string;
  totalCount: number;
  lockedCount: number;
}

/** The scope a purge applies to: every persona, or one persona id. */
export type PurgeScope = string;

/** Sentinel returned by {@link readScopeFromFooter} for an unreadable Scope segment. */
export const SCOPE_MALFORMED = 'malformed';

const SCOPE_SEGMENT = ' · Scope: ';
const SCOPE_SUFFIX_PATTERN = / · Scope: (all|[0-9a-f-]{36})$/i;

/** Build the picker select customId: `memory::purge-persona::<personalityId>`. */
export function buildPurgePersonaSelectId(personalityId: string): string {
  return purgePersonaFamily.build['purge-persona'](personalityId);
}

/** Parse the picker select customId; null when it is not one. */
export function parsePurgePersonaSelectId(customId: string): { personalityId: string } | null {
  const parsed = purgePersonaFamily.parse(customId);
  return parsed === null || parsed.personalityId === ''
    ? null
    : { personalityId: parsed.personalityId };
}

/** Build the picker row: one option per persona (capped) plus a final "all" option. */
export function buildPurgePersonaPickerRow(params: {
  personalityId: string;
  personas: PurgePersonaOption[];
  totalCount: number;
}): NonNullable<ReturnType<typeof buildBrowseSelectMenu>> {
  const { personalityId, personas, totalCount } = params;
  const items: PurgePersonaOption[] = [
    ...personas.slice(0, MAX_PERSONA_OPTIONS),
    { personaId: SCOPE_ALL, name: 'All personas', totalCount, lockedCount: 0 },
  ];
  const row = buildBrowseSelectMenu({
    items,
    customId: buildPurgePersonaSelectId(personalityId),
    placeholder: 'Choose which persona to purge',
    startIndex: 0,
    formatItem: persona => ({
      label:
        persona.personaId === SCOPE_ALL
          ? `All personas (${totalCount})`
          : `${persona.name} — ${persona.totalCount} memories`,
      value: persona.personaId,
    }),
  });
  if (row === null) {
    throw new Error('buildPurgePersonaPickerRow: unreachable empty option list');
  }
  return row;
}

/** Footer text for the warning embed; `scope: null` writes no Scope segment. */
export function buildPurgeFooter(personalityName: string, scope: PurgeScope | null): string {
  return `${FOOTER_PREFIX}${personalityName}${scope === null ? '' : `${SCOPE_SEGMENT}${scope}`}`;
}

/** Read the personality display name from footer text (null when not a purge footer). */
export function readNameFromFooter(footerText: string | undefined): string | null {
  if (footerText?.startsWith(FOOTER_PREFIX) !== true) {
    return null;
  }
  const body = footerText.slice(FOOTER_PREFIX.length);
  return body.replace(SCOPE_SUFFIX_PATTERN, '');
}

/**
 * Read the purge scope from footer text, anchored at the END so a character
 * name containing ` · ` still parses. No Scope segment = `'all'`. A Scope
 * segment that fails the anchored pattern is `SCOPE_MALFORMED`, never silently
 * "all".
 */
export function readScopeFromFooter(footerText: string | undefined): PurgeScope {
  if (footerText === undefined) {
    return SCOPE_MALFORMED;
  }
  const match = SCOPE_SUFFIX_PATTERN.exec(footerText);
  if (match !== null) {
    return match[1].toLowerCase() === SCOPE_ALL ? SCOPE_ALL : match[1];
  }
  return footerText.includes(SCOPE_SEGMENT) ? SCOPE_MALFORMED : SCOPE_ALL;
}
