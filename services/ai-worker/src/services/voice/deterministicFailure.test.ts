import { describe, it, expect } from 'vitest';
import { isDeterministicFailure } from './deterministicFailure.js';

describe('isDeterministicFailure', () => {
  it('returns true for an error that self-classifies isTransient === false', () => {
    expect(isDeterministicFailure({ isTransient: false })).toBe(true);
    expect(isDeterministicFailure(Object.assign(new Error('bad'), { isTransient: false }))).toBe(
      true
    );
  });

  it('returns false for an error that self-classifies isTransient === true', () => {
    expect(isDeterministicFailure(Object.assign(new Error('blip'), { isTransient: true }))).toBe(
      false
    );
  });

  it('returns false for an error without an isTransient field', () => {
    expect(isDeterministicFailure(new Error('network blip'))).toBe(false);
  });

  it('returns false for non-object values', () => {
    expect(isDeterministicFailure(null)).toBe(false);
    expect(isDeterministicFailure(undefined)).toBe(false);
    expect(isDeterministicFailure('isTransient')).toBe(false);
  });
});
