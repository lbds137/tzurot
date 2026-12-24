/**
 * Tests for Prisma Error Utilities
 */

import { describe, it, expect } from 'vitest';
import {
  isPrismaForeignKeyError,
  isPrismaRecordNotFound,
  isPrismaTransactionExpiredError,
  isPrismaUniqueConstraintError,
  isPrismaUniqueConstraintErrorOn,
} from './prismaErrors.js';

describe('isPrismaTransactionExpiredError', () => {
  it('returns true for a P2028 carrying a numeric meta.timeTaken (expired after start)', () => {
    const error = Object.assign(new Error('Transaction expired'), {
      code: 'P2028',
      meta: { operation: 'commit', timeout: 5000, timeTaken: 6023 },
    });
    expect(isPrismaTransactionExpiredError(error)).toBe(true);
  });

  it('returns false for a P2028 without meta (no timing evidence)', () => {
    expect(isPrismaTransactionExpiredError(Object.assign(new Error('x'), { code: 'P2028' }))).toBe(
      false
    );
  });

  it('returns false for a P2028 whose meta has no timeTaken (transaction never started)', () => {
    // A pool wait gives P2028 with empty meta. Retrying it adds load to a starved pool.
    const error = Object.assign(new Error('Unable to start a transaction'), {
      code: 'P2028',
      meta: {},
    });
    expect(isPrismaTransactionExpiredError(error)).toBe(false);
  });

  it('returns false when timeTaken is present but not a number', () => {
    const error = Object.assign(new Error('x'), { code: 'P2028', meta: { timeTaken: '6023' } });
    expect(isPrismaTransactionExpiredError(error)).toBe(false);
  });

  it('returns false for another code that carries timeTaken', () => {
    const error = Object.assign(new Error('x'), { code: 'P2034', meta: { timeTaken: 6023 } });
    expect(isPrismaTransactionExpiredError(error)).toBe(false);
  });

  it.each([null, undefined, 'P2028', 2028, true])('returns false for non-object %p', value => {
    expect(isPrismaTransactionExpiredError(value)).toBe(false);
  });
});

describe('isPrismaRecordNotFound', () => {
  it('returns true for an error carrying code P2025', () => {
    const error = Object.assign(new Error('Record to update not found'), { code: 'P2025' });
    expect(isPrismaRecordNotFound(error)).toBe(true);
  });

  it('returns false for a different Prisma code', () => {
    expect(isPrismaRecordNotFound({ code: 'P2002' })).toBe(false);
  });

  it('returns false for an object without a code', () => {
    expect(isPrismaRecordNotFound(new Error('boom'))).toBe(false);
  });

  it.each([null, undefined, 'P2025', 2025, true])('returns false for non-object %p', value => {
    expect(isPrismaRecordNotFound(value)).toBe(false);
  });
});

describe('isPrismaUniqueConstraintError', () => {
  it('should return true for P2002 error objects', () => {
    expect(isPrismaUniqueConstraintError({ code: 'P2002' })).toBe(true);
  });

  it('should return false for other Prisma error codes', () => {
    expect(isPrismaUniqueConstraintError({ code: 'P2025' })).toBe(false);
  });

  it('should return false for null', () => {
    expect(isPrismaUniqueConstraintError(null)).toBe(false);
  });

  it('should return false for undefined', () => {
    expect(isPrismaUniqueConstraintError(undefined)).toBe(false);
  });

  it('should return false for strings', () => {
    expect(isPrismaUniqueConstraintError('P2002')).toBe(false);
  });

  it('should return false for objects without code property', () => {
    expect(isPrismaUniqueConstraintError({ message: 'error' })).toBe(false);
  });

  it('should return false for plain Error instances', () => {
    expect(isPrismaUniqueConstraintError(new Error('P2002'))).toBe(false);
  });
});

describe('isPrismaUniqueConstraintErrorOn', () => {
  it('returns true when target includes all required columns', () => {
    const err = { code: 'P2002', meta: { target: ['owner_id', 'name'] } };
    expect(isPrismaUniqueConstraintErrorOn(err, ['owner_id', 'name'])).toBe(true);
  });

  it('returns true when target includes required columns and extras', () => {
    const err = { code: 'P2002', meta: { target: ['owner_id', 'name', 'tenant_id'] } };
    expect(isPrismaUniqueConstraintErrorOn(err, ['owner_id', 'name'])).toBe(true);
  });

  it('returns false when target is missing a required column', () => {
    const err = { code: 'P2002', meta: { target: ['owner_id'] } };
    expect(isPrismaUniqueConstraintErrorOn(err, ['owner_id', 'name'])).toBe(false);
  });

  it('returns false when target is the PK only (id)', () => {
    // The motivating case: a hypothetical UUIDv7 PK collision must NOT be
    // confused with an owner_id/name collision in the auto-suffix path.
    const err = { code: 'P2002', meta: { target: ['id'] } };
    expect(isPrismaUniqueConstraintErrorOn(err, ['owner_id', 'name'])).toBe(false);
  });

  it('returns false when error is not P2002', () => {
    const err = { code: 'P2025', meta: { target: ['owner_id', 'name'] } };
    expect(isPrismaUniqueConstraintErrorOn(err, ['owner_id', 'name'])).toBe(false);
  });

  it('returns false when meta is missing', () => {
    expect(isPrismaUniqueConstraintErrorOn({ code: 'P2002' }, ['owner_id'])).toBe(false);
  });

  it('returns false when meta.target is missing', () => {
    expect(isPrismaUniqueConstraintErrorOn({ code: 'P2002', meta: {} }, ['owner_id'])).toBe(false);
  });

  it('returns false when meta.target is not an array', () => {
    const err = { code: 'P2002', meta: { target: 'owner_id_name' } };
    expect(isPrismaUniqueConstraintErrorOn(err, ['owner_id', 'name'])).toBe(false);
  });

  it('returns false for null / undefined', () => {
    expect(isPrismaUniqueConstraintErrorOn(null, ['owner_id'])).toBe(false);
    expect(isPrismaUniqueConstraintErrorOn(undefined, ['owner_id'])).toBe(false);
  });
});

describe('isPrismaForeignKeyError', () => {
  it('is true for a P2003 error', () => {
    expect(isPrismaForeignKeyError(Object.assign(new Error('fk'), { code: 'P2003' }))).toBe(true);
  });

  it('is false for other codes and non-objects', () => {
    expect(isPrismaForeignKeyError(Object.assign(new Error('dup'), { code: 'P2002' }))).toBe(false);
    expect(isPrismaForeignKeyError(null)).toBe(false);
    expect(isPrismaForeignKeyError('P2003')).toBe(false);
  });
});
