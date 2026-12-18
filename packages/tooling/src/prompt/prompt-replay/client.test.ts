import { describe, it, expect } from 'vitest';

import { mapLoggedThinking } from './client.js';

describe('mapLoggedThinking', () => {
  it('maps a string effort to the object shape', () => {
    expect(mapLoggedThinking('high')).toEqual({ type: 'enabled', effort: 'high' });
  });

  it('maps a low string effort to the object shape', () => {
    expect(mapLoggedThinking('low')).toEqual({ type: 'enabled', effort: 'low' });
  });

  it('passes an object form through as the same reference', () => {
    const value = { type: 'disabled' };
    expect(mapLoggedThinking(value)).toBe(value);
  });

  it('returns non-string non-object values as-is', () => {
    expect(mapLoggedThinking(undefined)).toBeUndefined();
    expect(mapLoggedThinking(5)).toBe(5);
  });
});
