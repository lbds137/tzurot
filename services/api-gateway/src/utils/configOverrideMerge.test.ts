import { describe, it, expect } from 'vitest';
import { mergeConfigOverrides } from './configOverrideMerge.js';

describe('mergeConfigOverrides', () => {
  it('migrates a stored legacy showModelFooter onto footerStyle on write', () => {
    expect(mergeConfigOverrides({ showModelFooter: false }, { maxMessages: 5 })).toEqual({
      footerStyle: 'off',
      maxMessages: 5,
    });
  });

  it('clearing footerStyle does not resurrect a stored legacy off', () => {
    expect(
      mergeConfigOverrides({ showModelFooter: false, footerStyle: 'words' }, { footerStyle: null })
    ).toBeNull();
  });

  it('should merge valid input with empty existing', () => {
    const result = mergeConfigOverrides(null, { maxMessages: 25 });
    expect(result).toEqual({ maxMessages: 25 });
  });

  it('should merge valid input with existing values', () => {
    const existing = { maxMessages: 50, maxImages: 5 };
    const result = mergeConfigOverrides(existing, { maxMessages: 25 });
    expect(result).toEqual({ maxMessages: 25, maxImages: 5 });
  });

  it('should return "invalid" for invalid input', () => {
    const result = mergeConfigOverrides(null, { maxMessages: 'not-a-number' });
    expect(result).toBe('invalid');
  });

  it('should strip unknown keys and return null when no valid fields remain', () => {
    // .strip() discards unknown keys — with no valid fields, merged result is empty
    const result = mergeConfigOverrides(null, { unknownField: true });
    expect(result).toBeNull();
  });

  it('should preserve existing valid fields when input has only unknown keys', () => {
    // Existing valid fields survive a no-op PATCH with unknown fields
    const result = mergeConfigOverrides({ maxMessages: 50 }, { unknownField: true });
    expect(result).toEqual({ maxMessages: 50 });
  });

  it('accepts an existing row carrying the retired crossChannelRenderMode key and carries it over', () => {
    const result = mergeConfigOverrides({ crossChannelRenderMode: 'user-only' }, { maxImages: 5 });
    expect(result).toEqual({ crossChannelRenderMode: 'user-only', maxImages: 5 });
  });

  it('should strip null fields inherited from existing JSONB', () => {
    // Existing JSONB may contain nulls from prior clears; they get cleaned on merge
    const existing = { maxMessages: 50, maxImages: null };
    const result = mergeConfigOverrides(existing, { memoryLimit: 10 });
    expect(result).toEqual({ maxMessages: 50, memoryLimit: 10 });
  });

  it('should strip undefined fields inherited from existing JSONB', () => {
    const existing = { maxMessages: 50, maxImages: undefined };
    const result = mergeConfigOverrides(existing, { memoryLimit: 10 });
    expect(result).toEqual({ maxMessages: 50, memoryLimit: 10 });
  });

  it('should return null when merge result is empty', () => {
    const result = mergeConfigOverrides(null, {});
    expect(result).toBeNull();
  });

  it('should treat non-object existing as empty', () => {
    const result = mergeConfigOverrides('not-an-object', { maxMessages: 10 });
    expect(result).toEqual({ maxMessages: 10 });
  });

  it('should treat array existing as empty', () => {
    const result = mergeConfigOverrides([1, 2, 3], { maxImages: 3 });
    expect(result).toEqual({ maxImages: 3 });
  });

  it('should treat null input values as "clear override" (removes key from merged result)', () => {
    const existing = { maxMessages: 50, crossChannelHistoryEnabled: true };
    const result = mergeConfigOverrides(existing, { crossChannelHistoryEnabled: null });
    // null → undefined → stripped from merged result
    expect(result).toEqual({ maxMessages: 50 });
  });

  it('should clear boolean override back to inherited when null is sent', () => {
    const existing = { shareLtmAcrossPersonalities: true, maxImages: 5 };
    const result = mergeConfigOverrides(existing, { shareLtmAcrossPersonalities: null });
    expect(result).toEqual({ maxImages: 5 });
  });

  it('should return null when clearing the only existing override', () => {
    const existing = { crossChannelHistoryEnabled: true };
    const result = mergeConfigOverrides(existing, { crossChannelHistoryEnabled: null });
    expect(result).toBeNull();
  });

  it('should handle multiple fields', () => {
    const existing = { maxMessages: 50, memoryLimit: 20 };
    const result = mergeConfigOverrides(existing, {
      maxMessages: 30,
      maxImages: 5,
      crossChannelHistoryEnabled: true,
    });
    expect(result).toEqual({
      maxMessages: 30,
      maxImages: 5,
      memoryLimit: 20,
      crossChannelHistoryEnabled: true,
    });
  });

  describe('explicit OFF (CONFIG_WIRE_OFF) on null-terminal fields', () => {
    it('maps maxAge: -1 to stored null (explicit OFF survives the cleanup loop)', () => {
      expect(mergeConfigOverrides(null, { maxAge: -1 })).toEqual({ maxAge: null });
    });

    it('clears maxAge when null is sent (auto) — distinct from OFF', () => {
      expect(mergeConfigOverrides({ maxAge: 3600 }, { maxAge: null })).toBeNull();
    });

    it('preserves a previously stored OFF through unrelated writes', () => {
      expect(mergeConfigOverrides({ maxAge: null }, { maxMessages: 25 })).toEqual({
        maxAge: null,
        maxMessages: 25,
      });
    });

    it('replaces a stored OFF with a value', () => {
      expect(mergeConfigOverrides({ maxAge: null }, { maxAge: 7200 })).toEqual({ maxAge: 7200 });
    });

    it('rejects the OFF sentinel on non-terminal fields', () => {
      expect(mergeConfigOverrides(null, { maxMessages: -1 })).toBe('invalid');
    });

    it('still strips legacy null dirt on non-terminal fields from existing JSONB', () => {
      expect(mergeConfigOverrides({ maxImages: null, maxAge: null }, { memoryLimit: 5 })).toEqual({
        maxAge: null,
        memoryLimit: 5,
      });
    });
  });

  describe('opt-in sharing tier rules', () => {
    it.each(['personality', 'channel'] as const)(
      'returns "disallowed" when enabling opt-in sharing fields at %s tier',
      tier => {
        expect(mergeConfigOverrides(null, { crossChannelHistoryEnabled: true }, tier)).toBe(
          'disallowed'
        );
        expect(mergeConfigOverrides(null, { shareLtmAcrossPersonalities: true }, tier)).toBe(
          'disallowed'
        );
      }
    );

    it.each(['personality', 'channel'] as const)(
      'allows disabling or clearing opt-in sharing fields at %s tier',
      tier => {
        expect(
          mergeConfigOverrides(
            null,
            { crossChannelHistoryEnabled: false, shareLtmAcrossPersonalities: false },
            tier
          )
        ).toEqual({
          crossChannelHistoryEnabled: false,
          shareLtmAcrossPersonalities: false,
        });
        expect(
          mergeConfigOverrides(
            { crossChannelHistoryEnabled: false, maxMessages: 25 },
            { crossChannelHistoryEnabled: null },
            tier
          )
        ).toEqual({ maxMessages: 25 });
      }
    );

    it.each(['personality', 'channel'] as const)(
      'scrubs legacy true opt-in entries from existing JSONB during an unrelated write at %s tier',
      tier => {
        const existing = {
          crossChannelHistoryEnabled: true,
          shareLtmAcrossPersonalities: true,
          maxMessages: 40,
        };
        expect(mergeConfigOverrides(existing, { maxImages: 5 }, tier)).toEqual({
          maxMessages: 40,
          maxImages: 5,
        });
        expect(
          mergeConfigOverrides({ crossChannelHistoryEnabled: true }, { maxMessages: null }, tier)
        ).toBeNull();
      }
    );

    it.each(['admin', 'user-default', 'user-personality'] as const)(
      'allows enabling opt-in sharing fields at %s tier',
      tier => {
        expect(
          mergeConfigOverrides(
            null,
            { crossChannelHistoryEnabled: true, shareLtmAcrossPersonalities: true },
            tier
          )
        ).toEqual({
          crossChannelHistoryEnabled: true,
          shareLtmAcrossPersonalities: true,
        });
      }
    );

    it('leaves shareHistoryAcrossPersonalities unaffected at personality and channel tiers', () => {
      expect(
        mergeConfigOverrides(null, { shareHistoryAcrossPersonalities: 'always' }, 'personality')
      ).toEqual({ shareHistoryAcrossPersonalities: 'always' });
      expect(
        mergeConfigOverrides(null, { shareHistoryAcrossPersonalities: 'never' }, 'channel')
      ).toEqual({ shareHistoryAcrossPersonalities: 'never' });
    });
  });
});
