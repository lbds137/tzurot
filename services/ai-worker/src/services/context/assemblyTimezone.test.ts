import { describe, it, expect, vi } from 'vitest';
import { DEFAULT_USER_TIMEZONE } from '@tzurot/common-types/constants/timezone';
import { resolveAssemblyTimezone } from './assemblyTimezone.js';

describe('resolveAssemblyTimezone', () => {
  it('gives an anonymous summon the default zone and reads no one’s zone', async () => {
    const getUserTimezone = vi.fn().mockResolvedValue('America/New_York');
    const zone = await resolveAssemblyTimezone({ kind: 'incognito' }, 'user-1', {
      getUserTimezone,
    });
    expect(zone).toBe(DEFAULT_USER_TIMEZONE);
    expect(getUserTimezone).not.toHaveBeenCalled();
  });

  it('reads the invoking person’s zone for a personal turn', async () => {
    const getUserTimezone = vi.fn().mockResolvedValue('America/New_York');
    const zone = await resolveAssemblyTimezone(
      { kind: 'personal', activePersonaId: 'persona-1', activePersonaName: 'Lila' },
      'user-1',
      { getUserTimezone }
    );
    expect(zone).toBe('America/New_York');
    expect(getUserTimezone).toHaveBeenCalledWith('user-1');
  });
});
