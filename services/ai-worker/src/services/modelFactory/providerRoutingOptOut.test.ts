import { describe, it, expect } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { providerRoutingFields, shouldSkipProviderRouting } from './providerRoutingOptOut.js';

describe('shouldSkipProviderRouting', () => {
  it('skips only for flag + user key + OpenRouter', () => {
    expect(
      shouldSkipProviderRouting({
        providerRoutingOptOut: true,
        keyProvenance: 'user',
        provider: AIProvider.OpenRouter,
      })
    ).toBe(true);
  });

  it('does not skip when the flag is off', () => {
    expect(
      shouldSkipProviderRouting({
        providerRoutingOptOut: false,
        keyProvenance: 'user',
        provider: AIProvider.OpenRouter,
      })
    ).toBe(false);
  });

  it.each(['system', 'none'] as const)('does not skip on a %s-provenance key', provenance => {
    expect(
      shouldSkipProviderRouting({
        providerRoutingOptOut: true,
        keyProvenance: provenance,
        provider: AIProvider.OpenRouter,
      })
    ).toBe(false);
  });

  it('does not skip for a non-OpenRouter provider', () => {
    expect(
      shouldSkipProviderRouting({
        providerRoutingOptOut: true,
        keyProvenance: 'user',
        provider: AIProvider.ZaiCoding,
      })
    ).toBe(false);
  });

  it('does not skip when the provider is unknown', () => {
    expect(
      shouldSkipProviderRouting({
        providerRoutingOptOut: true,
        keyProvenance: 'user',
        provider: undefined,
      })
    ).toBe(false);
  });
});

describe('providerRoutingFields', () => {
  it('returns skipProviderRouting: true when skipping', () => {
    expect(
      providerRoutingFields({
        providerRoutingOptOut: true,
        keyProvenance: 'user',
        provider: AIProvider.OpenRouter,
      })
    ).toEqual({ skipProviderRouting: true });
  });

  it('returns an object with no key when routing stays pinned', () => {
    const fields = providerRoutingFields({
      providerRoutingOptOut: false,
      keyProvenance: 'user',
      provider: AIProvider.OpenRouter,
    });
    expect(Object.keys(fields)).toEqual([]);
  });
});
