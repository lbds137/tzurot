import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockWarn = vi.hoisted(() => vi.fn());

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({ warn: mockWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { toResponseSystemSettings } from './systemSettingsResponse.js';

describe('toResponseSystemSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps valid known keys and unknown keys untouched', () => {
    const bag = { recentDaysDigestForEveryone: true, futureKey: { nested: 1 } };

    expect(toResponseSystemSettings(bag)).toEqual(bag);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('leaves out a malformed known key and logs its name without the value', () => {
    const result = toResponseSystemSettings({
      recentDaysDigestEnabled: 'secret-looking-value',
      recentDaysDigestForEveryone: false,
    });

    expect(result).toEqual({ recentDaysDigestForEveryone: false });
    expect(mockWarn).toHaveBeenCalledWith(
      { key: 'recentDaysDigestEnabled' },
      'Stored system setting is malformed; left out of the response'
    );
    expect(JSON.stringify(mockWarn.mock.calls)).not.toContain('secret-looking-value');
  });

  it('answers an empty bag for a null column', () => {
    expect(toResponseSystemSettings(null)).toEqual({});
  });
});
