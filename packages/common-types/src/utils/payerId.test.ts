import { describe, it, expect } from 'vitest';
import { payerIdOf } from './payerId.js';

describe('payerIdOf', () => {
  it('names the author on an ordinary turn', () => {
    expect(payerIdOf({ userId: 'author' })).toBe('author');
  });

  it('names whoever clicked on a reroll by another user', () => {
    expect(payerIdOf({ userId: 'author', reroll: { payerUserId: 'operator' } })).toBe('operator');
  });

  it('names the author on a reroll of their own reply', () => {
    expect(payerIdOf({ userId: 'author', reroll: { payerUserId: 'author' } })).toBe('author');
  });

  it('reads the payer of a preprocessing job context', () => {
    expect(payerIdOf({ userId: 'author', payerUserId: 'operator' })).toBe('operator');
  });

  it('falls back to the author for a preprocessing job context without a payer', () => {
    expect(payerIdOf({ userId: 'author', payerUserId: undefined })).toBe('author');
  });

  it.each([{}, { payerUserId: '' }])(
    'throws for a reroll missing its payer instead of billing the author (%o)',
    reroll => {
      expect(() =>
        payerIdOf({ userId: 'author', reroll: reroll as { payerUserId: string } })
      ).toThrow('missing its payer');
    }
  );
});
