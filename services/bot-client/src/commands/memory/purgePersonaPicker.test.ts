/**
 * Tests for the purge persona picker + footer scope helpers.
 */

import { describe, it, expect } from 'vitest';
import { DestructiveCustomIds } from '../../utils/customIds.js';
import {
  MAX_PERSONA_OPTIONS,
  SCOPE_ALL,
  buildPurgeFooter,
  buildPurgePersonaPickerRow,
  buildPurgePersonaSelectId,
  parsePurgePersonaSelectId,
  readNameFromFooter,
  readScopeFromFooter,
} from './purgePersonaPicker.js';

const UUID = '7c3e1a77-0000-4000-8000-00000000a001';
const DISCORD_CUSTOM_ID_MAX = 100;
const DISCORD_SELECT_OPTIONS_MAX = 25;
const DISCORD_OPTION_LABEL_MAX = 100;
const DISCORD_FOOTER_MAX = 2048;

function personas(count: number, name = 'Persona') {
  return Array.from({ length: count }, (_, i) => ({
    personaId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    name: `${name} ${i}`,
    totalCount: i + 1,
    lockedCount: 0,
  }));
}

function optionsOf(row: ReturnType<typeof buildPurgePersonaPickerRow>) {
  return row.toJSON().components[0].options;
}

describe('purge persona select customId', () => {
  it('round-trips the personalityId', () => {
    expect(parsePurgePersonaSelectId(buildPurgePersonaSelectId(UUID))).toEqual({
      personalityId: UUID,
    });
  });

  it('does not claim other memory customIds', () => {
    expect(parsePurgePersonaSelectId('memory::destructive::confirm_button::purge::x')).toBeNull();
    expect(parsePurgePersonaSelectId(`memory::purge-persona::${UUID}::extra`)).toBeNull();
    expect(parsePurgePersonaSelectId('memory::purge-persona::')).toBeNull();
  });

  it('stays inside the Discord customId cap', () => {
    expect(buildPurgePersonaSelectId(UUID).length).toBeLessThanOrEqual(DISCORD_CUSTOM_ID_MAX);
  });

  it('cannot also carry a second UUID in the destructive customId (why scope rides the footer)', () => {
    const destructive = DestructiveCustomIds.confirmButton('memory', 'purge', UUID);
    expect(destructive.length).toBeLessThanOrEqual(DISCORD_CUSTOM_ID_MAX);
    expect(destructive.length + 1 + UUID.length).toBeGreaterThan(DISCORD_CUSTOM_ID_MAX);
  });
});

describe('buildPurgePersonaPickerRow', () => {
  it('lists each persona then a final "all" option', () => {
    const options = optionsOf(
      buildPurgePersonaPickerRow({ personalityId: UUID, personas: personas(2), totalCount: 3 })
    );
    expect(options.map(o => o.value)).toEqual([
      personas(2)[0].personaId,
      personas(2)[1].personaId,
      SCOPE_ALL,
    ]);
    expect(options.at(-1)?.label).toBe('3. All personas (3)');
  });

  it('caps at the Discord option limit, keeping the first 24 personas plus "all"', () => {
    const options = optionsOf(
      buildPurgePersonaPickerRow({ personalityId: UUID, personas: personas(40), totalCount: 99 })
    );
    expect(MAX_PERSONA_OPTIONS).toBe(DISCORD_SELECT_OPTIONS_MAX - 1);
    expect(options).toHaveLength(DISCORD_SELECT_OPTIONS_MAX);
    expect(options[0].value).toBe(personas(40)[0].personaId);
    expect(options[MAX_PERSONA_OPTIONS - 1].value).toBe(
      personas(40)[MAX_PERSONA_OPTIONS - 1].personaId
    );
    expect(options.at(-1)?.value).toBe(SCOPE_ALL);
  });

  it('truncates long persona names to the Discord label cap', () => {
    const options = optionsOf(
      buildPurgePersonaPickerRow({
        personalityId: UUID,
        personas: personas(2, 'x'.repeat(300)),
        totalCount: 3,
      })
    );
    for (const option of options) {
      expect(option.label.length).toBeLessThanOrEqual(DISCORD_OPTION_LABEL_MAX);
    }
  });
});

describe('footer scope state', () => {
  it('round-trips name and persona scope', () => {
    const footer = buildPurgeFooter('Lilith', UUID);
    expect(footer).toBe(`Character: Lilith · Scope: ${UUID}`);
    expect(readNameFromFooter(footer)).toBe('Lilith');
    expect(readScopeFromFooter(footer)).toBe(UUID);
  });

  it('round-trips the all scope and reads a footer with no Scope segment as all', () => {
    expect(readScopeFromFooter(buildPurgeFooter('Lilith', SCOPE_ALL))).toBe(SCOPE_ALL);
    expect(readScopeFromFooter(buildPurgeFooter('Lilith', null))).toBe(SCOPE_ALL);
    expect(readNameFromFooter(buildPurgeFooter('Lilith', null))).toBe('Lilith');
  });

  it('parses from the end so names containing " · " survive', () => {
    const footer = buildPurgeFooter('A · B', UUID);
    expect(readNameFromFooter(footer)).toBe('A · B');
    expect(readScopeFromFooter(footer)).toBe(UUID);
  });

  it('flags a malformed Scope segment instead of reading it as all', () => {
    expect(readScopeFromFooter('Character: Lilith · Scope: nope')).toBe('malformed');
    expect(readScopeFromFooter('Character: Lilith · Scope: ')).toBe('malformed');
    expect(readScopeFromFooter(undefined)).toBe('malformed');
  });

  it('returns null for a non-purge footer', () => {
    expect(readNameFromFooter('Something else')).toBeNull();
    expect(readNameFromFooter(undefined)).toBeNull();
  });

  it('keeps a long name inside the Discord footer cap', () => {
    expect(buildPurgeFooter('n'.repeat(100), UUID).length).toBeLessThanOrEqual(DISCORD_FOOTER_MAX);
  });
});
