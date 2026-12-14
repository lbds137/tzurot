import { describe, it, expect } from 'vitest';
import { FULL_SHA } from './sha.js';

describe('FULL_SHA', () => {
  it('accepts a full 40-character hex SHA in lower case', () => {
    expect(FULL_SHA.test('1deec110f27d0fb6410ddc2f64775b989a4c52b5')).toBe(true);
  });

  it('accepts a full 40-character hex SHA in upper case', () => {
    expect(FULL_SHA.test('1DEEC110F27D0FB6410DDC2F64775B989A4C52B5')).toBe(true);
  });

  it('rejects a 39-character hex string', () => {
    expect(FULL_SHA.test('a'.repeat(39))).toBe(false);
  });

  it('rejects a 41-character hex string', () => {
    expect(FULL_SHA.test('a'.repeat(41))).toBe(false);
  });

  it('rejects a 40-character string containing a non-hex character', () => {
    expect(FULL_SHA.test(`${'a'.repeat(39)}g`)).toBe(false);
  });

  it('rejects a SHA with a leading space', () => {
    expect(FULL_SHA.test(` ${'a'.repeat(40)}`)).toBe(false);
  });
});
