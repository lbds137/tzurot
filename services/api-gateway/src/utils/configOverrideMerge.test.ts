import { describe, it, expect } from 'vitest';
import { WRITABLE_CONFIG_TIERS } from '@tzurot/common-types/schemas/api/configOverrides';
import { mergeConfigOverrides } from './configOverrideMerge.js';

describe('mergeConfigOverrides', () => {
  it('migrates a stored legacy showModelFooter onto footerStyle on write', () => {
    expect(
      mergeConfigOverrides({ showModelFooter: false }, { maxMessages: 5 }, 'user-default')
    ).toEqual({
      ok: true,
      merged: {
        footerStyle: 'off',
        maxMessages: 5,
      },
    });
  });

  it('clearing footerStyle does not resurrect a stored legacy off', () => {
    expect(
      mergeConfigOverrides(
        { showModelFooter: false, footerStyle: 'words' },
        { footerStyle: null },
        'user-default'
      )
    ).toEqual({ ok: true, merged: null });
  });

  it('should merge valid input with empty existing', () => {
    const result = mergeConfigOverrides(null, { maxMessages: 25 }, 'user-default');
    expect(result).toEqual({ ok: true, merged: { maxMessages: 25 } });
  });

  it('should merge valid input with existing values', () => {
    const existing = { maxMessages: 50, maxImages: 5 };
    const result = mergeConfigOverrides(existing, { maxMessages: 25 }, 'user-default');
    expect(result).toEqual({ ok: true, merged: { maxMessages: 25, maxImages: 5 } });
  });

  it('should return invalid kind for invalid input', () => {
    const result = mergeConfigOverrides(null, { maxMessages: 'not-a-number' }, 'user-default');
    expect(result).toEqual({ ok: false, kind: 'invalid' });
  });

  it('should strip unknown keys and return null when no valid fields remain', () => {
    // .strip() discards unknown keys — with no valid fields, merged result is empty
    const result = mergeConfigOverrides(null, { unknownField: true }, 'user-default');
    expect(result).toEqual({ ok: true, merged: null });
  });

  it('should preserve existing valid fields when input has only unknown keys', () => {
    // Existing valid fields survive a no-op PATCH with unknown fields
    const result = mergeConfigOverrides(
      { maxMessages: 50 },
      { unknownField: true },
      'user-default'
    );
    expect(result).toEqual({ ok: true, merged: { maxMessages: 50 } });
  });

  it('accepts an existing row carrying the retired crossChannelRenderMode key and carries it over', () => {
    const result = mergeConfigOverrides(
      { crossChannelRenderMode: 'user-only' },
      { maxImages: 5 },
      'user-default'
    );
    expect(result).toEqual({
      ok: true,
      merged: { crossChannelRenderMode: 'user-only', maxImages: 5 },
    });
  });

  it('should strip null fields inherited from existing JSONB', () => {
    // Existing JSONB may contain nulls from prior clears; they get cleaned on merge
    const existing = { maxMessages: 50, maxImages: null };
    const result = mergeConfigOverrides(existing, { memoryLimit: 10 }, 'user-default');
    expect(result).toEqual({ ok: true, merged: { maxMessages: 50, memoryLimit: 10 } });
  });

  it('should strip undefined fields inherited from existing JSONB', () => {
    const existing = { maxMessages: 50, maxImages: undefined };
    const result = mergeConfigOverrides(existing, { memoryLimit: 10 }, 'user-default');
    expect(result).toEqual({ ok: true, merged: { maxMessages: 50, memoryLimit: 10 } });
  });

  it('should return null when merge result is empty', () => {
    const result = mergeConfigOverrides(null, {}, 'user-default');
    expect(result).toEqual({ ok: true, merged: null });
  });

  it('should treat non-object existing as empty', () => {
    const result = mergeConfigOverrides('not-an-object', { maxMessages: 10 }, 'user-default');
    expect(result).toEqual({ ok: true, merged: { maxMessages: 10 } });
  });

  it('should treat array existing as empty', () => {
    const result = mergeConfigOverrides([1, 2, 3], { maxImages: 3 }, 'user-default');
    expect(result).toEqual({ ok: true, merged: { maxImages: 3 } });
  });

  it('should treat null input values as "clear override" (removes key from merged result)', () => {
    const existing = { maxMessages: 50, crossChannelHistoryEnabled: true };
    const result = mergeConfigOverrides(
      existing,
      { crossChannelHistoryEnabled: null },
      'user-default'
    );
    // null → undefined → stripped from merged result
    expect(result).toEqual({ ok: true, merged: { maxMessages: 50 } });
  });

  it('should clear boolean override back to inherited when null is sent', () => {
    const existing = { shareLtmAcrossPersonalities: true, maxImages: 5 };
    const result = mergeConfigOverrides(
      existing,
      { shareLtmAcrossPersonalities: null },
      'user-default'
    );
    expect(result).toEqual({ ok: true, merged: { maxImages: 5 } });
  });

  it('should return null when clearing the only existing override', () => {
    const existing = { crossChannelHistoryEnabled: true };
    const result = mergeConfigOverrides(
      existing,
      { crossChannelHistoryEnabled: null },
      'user-default'
    );
    expect(result).toEqual({ ok: true, merged: null });
  });

  it('should handle multiple fields', () => {
    const existing = { maxMessages: 50, memoryLimit: 20 };
    const result = mergeConfigOverrides(
      existing,
      {
        maxMessages: 30,
        maxImages: 5,
        crossChannelHistoryEnabled: true,
      },
      'user-default'
    );
    expect(result).toEqual({
      ok: true,
      merged: {
        maxMessages: 30,
        maxImages: 5,
        memoryLimit: 20,
        crossChannelHistoryEnabled: true,
      },
    });
  });

  describe('explicit OFF (CONFIG_WIRE_OFF) on null-terminal fields', () => {
    it('maps maxAge: -1 to stored null (explicit OFF survives the cleanup loop)', () => {
      expect(mergeConfigOverrides(null, { maxAge: -1 }, 'user-default')).toEqual({
        ok: true,
        merged: { maxAge: null },
      });
    });

    it('clears maxAge when null is sent (auto) — distinct from OFF', () => {
      expect(mergeConfigOverrides({ maxAge: 3600 }, { maxAge: null }, 'user-default')).toEqual({
        ok: true,
        merged: null,
      });
    });

    it('preserves a previously stored OFF through unrelated writes', () => {
      expect(mergeConfigOverrides({ maxAge: null }, { maxMessages: 25 }, 'user-default')).toEqual({
        ok: true,
        merged: {
          maxAge: null,
          maxMessages: 25,
        },
      });
    });

    it('replaces a stored OFF with a value', () => {
      expect(mergeConfigOverrides({ maxAge: null }, { maxAge: 7200 }, 'user-default')).toEqual({
        ok: true,
        merged: { maxAge: 7200 },
      });
    });

    it('rejects the OFF sentinel on non-terminal fields', () => {
      expect(mergeConfigOverrides(null, { maxMessages: -1 }, 'user-default')).toEqual({
        ok: false,
        kind: 'invalid',
      });
    });

    it('still strips legacy null dirt on non-terminal fields from existing JSONB', () => {
      expect(
        mergeConfigOverrides({ maxImages: null, maxAge: null }, { memoryLimit: 5 }, 'user-default')
      ).toEqual({
        ok: true,
        merged: {
          maxAge: null,
          memoryLimit: 5,
        },
      });
    });
  });

  describe('opt-in sharing tier rules', () => {
    const OPT_IN_REASON =
      'Cross-channel history and shared memories can only be enabled in user settings';

    it.each(['personality', 'channel'] as const)(
      'returns disallowed with reason when enabling opt-in sharing fields at %s tier',
      tier => {
        expect(mergeConfigOverrides(null, { crossChannelHistoryEnabled: true }, tier)).toEqual({
          ok: false,
          kind: 'disallowed',
          reason: OPT_IN_REASON,
        });
        expect(mergeConfigOverrides(null, { shareLtmAcrossPersonalities: true }, tier)).toEqual({
          ok: false,
          kind: 'disallowed',
          reason: OPT_IN_REASON,
        });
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
          ok: true,
          merged: {
            crossChannelHistoryEnabled: false,
            shareLtmAcrossPersonalities: false,
          },
        });
        expect(
          mergeConfigOverrides(
            { crossChannelHistoryEnabled: false, maxMessages: 25 },
            { crossChannelHistoryEnabled: null },
            tier
          )
        ).toEqual({ ok: true, merged: { maxMessages: 25 } });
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
          ok: true,
          merged: {
            maxMessages: 40,
            maxImages: 5,
          },
        });
        expect(
          mergeConfigOverrides({ crossChannelHistoryEnabled: true }, { maxMessages: null }, tier)
        ).toEqual({ ok: true, merged: null });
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
          ok: true,
          merged: {
            crossChannelHistoryEnabled: true,
            shareLtmAcrossPersonalities: true,
          },
        });
      }
    );

    it('leaves shareHistoryAcrossPersonalities unaffected at personality and channel tiers', () => {
      expect(
        mergeConfigOverrides(null, { shareHistoryAcrossPersonalities: 'always' }, 'personality')
      ).toEqual({ ok: true, merged: { shareHistoryAcrossPersonalities: 'always' } });
      expect(
        mergeConfigOverrides(null, { shareHistoryAcrossPersonalities: 'never' }, 'channel')
      ).toEqual({ ok: true, merged: { shareHistoryAcrossPersonalities: 'never' } });
    });
  });

  describe('admin-only field tier rules (voiceTranscriptionEnabled)', () => {
    const VOICE_REASON = 'Voice transcription can only be configured in admin settings';

    it.each(['personality', 'channel', 'user-default', 'user-personality'] as const)(
      'rejects setting voiceTranscriptionEnabled to true or false at %s tier with clear reason',
      tier => {
        expect(mergeConfigOverrides(null, { voiceTranscriptionEnabled: true }, tier)).toEqual({
          ok: false,
          kind: 'disallowed',
          reason: VOICE_REASON,
        });
        expect(mergeConfigOverrides(null, { voiceTranscriptionEnabled: false }, tier)).toEqual({
          ok: false,
          kind: 'disallowed',
          reason: VOICE_REASON,
        });
      }
    );

    it.each(WRITABLE_CONFIG_TIERS)(
      'allows clearing voiceTranscriptionEnabled via null at %s tier (including scrubbing legacy stored value)',
      tier => {
        expect(
          mergeConfigOverrides(
            { voiceTranscriptionEnabled: false, maxMessages: 30 },
            { voiceTranscriptionEnabled: null },
            tier
          )
        ).toEqual({ ok: true, merged: { maxMessages: 30 } });
        expect(
          mergeConfigOverrides(
            { voiceTranscriptionEnabled: false },
            { voiceTranscriptionEnabled: null },
            tier
          )
        ).toEqual({ ok: true, merged: null });
      }
    );

    it.each(['personality', 'channel', 'user-default', 'user-personality'] as const)(
      'scrubs legacy voiceTranscriptionEnabled from existing JSONB on unrelated writes at %s tier',
      tier => {
        expect(
          mergeConfigOverrides(
            { voiceTranscriptionEnabled: false, maxMessages: 30 },
            { maxImages: 5 },
            tier
          )
        ).toEqual({ ok: true, merged: { maxMessages: 30, maxImages: 5 } });
      }
    );

    it('allows setting voiceTranscriptionEnabled at admin tier', () => {
      expect(mergeConfigOverrides(null, { voiceTranscriptionEnabled: false }, 'admin')).toEqual({
        ok: true,
        merged: { voiceTranscriptionEnabled: false },
      });
      expect(
        mergeConfigOverrides(
          { voiceTranscriptionEnabled: false },
          { voiceTranscriptionEnabled: true },
          'admin'
        )
      ).toEqual({
        ok: true,
        merged: { voiceTranscriptionEnabled: true },
      });
    });
  });
});
