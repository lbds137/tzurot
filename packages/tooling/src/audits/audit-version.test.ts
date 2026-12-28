import { describe, it, expect } from 'vitest';
import { TEST_AUDIT_IMPL_VERSION } from './audit-version.js';

describe('TEST_AUDIT_IMPL_VERSION', () => {
  it('is a positive integer', () => {
    expect(Number.isInteger(TEST_AUDIT_IMPL_VERSION)).toBe(true);
    expect(TEST_AUDIT_IMPL_VERSION).toBeGreaterThan(0);
  });
});
