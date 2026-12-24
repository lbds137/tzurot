import { describe, it, expect } from 'vitest';
import { resolveIncognito } from './incognitoMode.js';

type Ctx = Parameters<typeof resolveIncognito>[0];

/** A context carrying only the fields the resolution reads. */
function ctx(kind: 'personal' | 'incognito', reroll?: Ctx['reroll']): Ctx {
  return { userId: 'u1', summonAnonymity: { kind }, reroll } as unknown as Ctx;
}
const personal = ctx('personal');
const anonymous = ctx('incognito');

const mode = (leavesTrace: boolean): Ctx['turnMode'] => ({
  usesPast: true,
  leavesTrace,
  knowsYou: true,
});

describe('resolveIncognito', () => {
  it('is not incognito with no summon, no skip and a mode that leaves a trace', () => {
    expect(resolveIncognito({ ...personal, turnMode: mode(true) })).toEqual({
      active: false,
      kind: undefined,
    });
  });

  it('is a session when the job mode leaves no trace', () => {
    expect(resolveIncognito({ ...personal, turnMode: mode(false) })).toEqual({
      active: true,
      kind: 'session',
    });
  });

  it('is a session for a reroll that carries skipMemoryWrite', () => {
    const result = resolveIncognito({
      ...ctx('personal', {
        rowId: 'r',
        attemptId: 'a',
        payerUserId: 'operator-999',
        skipMemoryWrite: true,
      }),
      turnMode: mode(true),
    });

    expect(result).toEqual({ active: true, kind: 'session' });
  });

  it('is a session when the job carries no mode: an absent mode leaves no trace', () => {
    expect(resolveIncognito(personal)).toEqual({ active: true, kind: 'session' });
  });

  it('is a summon over a job mode that leaves a trace', () => {
    expect(resolveIncognito({ ...anonymous, turnMode: mode(true) })).toEqual({
      active: true,
      kind: 'summon',
    });
  });

  it('stays incognito for a reroll carrying skipMemoryWrite even when the mode leaves a trace', () => {
    const reroll = { rowId: 'r', attemptId: 'a', payerUserId: 'p', skipMemoryWrite: true };

    const result = resolveIncognito({ ...ctx('personal', reroll), turnMode: mode(true) });

    expect(result).toEqual({ active: true, kind: 'session' });
  });

  it('is a summon, outranking an absent mode', () => {
    expect(resolveIncognito(anonymous)).toEqual({
      active: true,
      kind: 'summon',
    });
  });
});
