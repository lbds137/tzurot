import { describe, it, expect, vi } from 'vitest';
import { resolveIncognito } from './incognitoMode.js';

type Ctx = Parameters<typeof resolveIncognito>[0];

/** A context carrying only the fields the resolution reads. */
function ctx(kind: 'personal' | 'incognito', reroll?: Ctx['reroll']): Ctx {
  return { userId: 'u1', summonAnonymity: { kind }, reroll } as unknown as Ctx;
}
const personal = ctx('personal');
const anonymous = ctx('incognito');

describe('resolveIncognito', () => {
  it('is not incognito with no summon, no skip and no session', async () => {
    expect(await resolveIncognito(personal, async () => false)).toEqual({
      active: false,
      summon: false,
      kind: undefined,
    });
  });

  it('is a session when the requester session is live', async () => {
    expect(await resolveIncognito(personal, async () => true)).toEqual({
      active: true,
      summon: false,
      kind: 'session',
    });
  });

  it('is a session for a reroll that carries skipMemoryWrite, without asking Redis', async () => {
    const isSessionActive = vi.fn(async () => false);

    const result = await resolveIncognito(
      ctx('personal', {
        rowId: 'r',
        attemptId: 'a',
        payerUserId: 'operator-999',
        skipMemoryWrite: true,
      }),
      isSessionActive
    );

    expect(result).toEqual({ active: true, summon: false, kind: 'session' });
    expect(isSessionActive).not.toHaveBeenCalled();
  });

  const mode = (leavesTrace: boolean): Ctx['turnMode'] => ({
    usesPast: true,
    leavesTrace,
    knowsYou: true,
  });

  it.each([
    { leavesTrace: false, stored: false, active: true },
    { leavesTrace: true, stored: true, active: false },
  ])(
    'follows the job mode (leavesTrace=$leavesTrace) over an opposite store, without reading it',
    async ({ leavesTrace, stored, active }) => {
      const isSessionActive = vi.fn(async () => stored);

      const result = await resolveIncognito(
        { ...personal, turnMode: mode(leavesTrace) },
        isSessionActive
      );

      expect(result.active).toBe(active);
      expect(isSessionActive).not.toHaveBeenCalled();
    }
  );

  it('lets the store decide when the job carries no mode', async () => {
    const isSessionActive = vi.fn(async () => true);

    const result = await resolveIncognito(personal, isSessionActive);

    expect(result.active).toBe(true);
    expect(isSessionActive).toHaveBeenCalledTimes(1);
  });

  it('is a summon over a job mode that leaves a trace', async () => {
    const result = await resolveIncognito(
      { ...anonymous, turnMode: mode(true) },
      async () => false
    );

    expect(result).toEqual({ active: true, summon: true, kind: 'summon' });
  });

  it('stays incognito for a reroll carrying skipMemoryWrite even when the mode leaves a trace', async () => {
    const reroll = { rowId: 'r', attemptId: 'a', payerUserId: 'p', skipMemoryWrite: true };

    const result = await resolveIncognito(
      { ...ctx('personal', reroll), turnMode: mode(true) },
      async () => false
    );

    expect(result).toEqual({ active: true, summon: false, kind: 'session' });
  });

  it('is a summon, outranking a live session, without asking Redis', async () => {
    const isSessionActive = vi.fn(async () => true);

    expect(await resolveIncognito(anonymous, isSessionActive)).toEqual({
      active: true,
      summon: true,
      kind: 'summon',
    });
    expect(isSessionActive).not.toHaveBeenCalled();
  });
});
