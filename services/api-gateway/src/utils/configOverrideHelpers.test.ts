import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@tzurot/common-types/services/prisma';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

import {
  tryInvalidateCache,
  mergeAndValidateOverrides,
  getValidatedPersonalityId,
  validatePersonalityIdValue,
} from './configOverrideHelpers.js';
import type { Request, Response } from 'express';

// Mock the merge function to control its return values
const mockMerge = vi.fn();
vi.mock('./configOverrideMerge.js', () => ({
  mergeConfigOverrides: (...args: unknown[]) => mockMerge(...args),
}));

const mockSendError = vi.fn();
vi.mock('./responseHelpers.js', () => ({
  sendError: (...args: unknown[]) => mockSendError(...args),
}));

vi.mock('./errorResponses.js', () => ({
  ErrorResponses: {
    validationError: (msg: string) => ({ error: 'VALIDATION', message: msg }),
    notFound: (resource: string) => ({ error: 'NOT_FOUND', message: `${resource} not found` }),
  },
}));

describe('tryInvalidateCache', () => {
  beforeEach(() => vi.resetAllMocks());

  it('should call the invalidation function when provided', async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    await tryInvalidateCache(fn);
    expect(fn).toHaveBeenCalledOnce();
  });

  it('should skip silently when fn is undefined', async () => {
    await tryInvalidateCache(undefined);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('should swallow errors and log warning with context', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('Redis down'));
    await tryInvalidateCache(fn, { discordUserId: 'user-123' });
    expect(fn).toHaveBeenCalledOnce();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), discordUserId: 'user-123' }),
      'Failed to publish cache invalidation'
    );
  });
});

describe('mergeAndValidateOverrides', () => {
  const mockRes = {} as never;

  beforeEach(() => vi.resetAllMocks());

  it('should reject non-object body', () => {
    const result = mergeAndValidateOverrides(null, 'not-an-object', mockRes, 'user-default');
    expect(result.merged).toBeUndefined();
    expect(mockSendError).toHaveBeenCalledOnce();
  });

  it('should reject null body', () => {
    const result = mergeAndValidateOverrides(null, null, mockRes, 'user-default');
    expect(result.merged).toBeUndefined();
    expect(mockSendError).toHaveBeenCalledOnce();
  });

  it('should reject array body', () => {
    const result = mergeAndValidateOverrides(null, [1, 2, 3], mockRes, 'user-default');
    expect(result.merged).toBeUndefined();
    expect(mockSendError).toHaveBeenCalledOnce();
  });

  it('should return merged value on success and forward tier to mergeConfigOverrides', () => {
    const merged = { maxMessages: 50 };
    mockMerge.mockReturnValue({ ok: true, merged });

    const result = mergeAndValidateOverrides(
      { maxMessages: 25 },
      { maxMessages: 50 },
      mockRes,
      'personality'
    );
    expect(mockMerge).toHaveBeenCalledWith({ maxMessages: 25 }, { maxMessages: 50 }, 'personality');
    expect(result.merged).toEqual(merged);
    expect(result.prismaValue).toEqual(merged);
    expect(mockSendError).not.toHaveBeenCalled();
  });

  it('should return null merged with Prisma.JsonNull when merge clears all', () => {
    mockMerge.mockReturnValue({ ok: true, merged: null });

    const result = mergeAndValidateOverrides(
      { maxMessages: 25 },
      { maxMessages: null },
      mockRes,
      'channel'
    );
    expect(mockMerge).toHaveBeenCalledWith({ maxMessages: 25 }, { maxMessages: null }, 'channel');
    expect(result.merged).toBeNull();
    expect(result.prismaValue).toBe(Prisma.JsonNull);
  });

  it('should send error on invalid merge result', () => {
    mockMerge.mockReturnValue({ ok: false, kind: 'invalid' });

    const result = mergeAndValidateOverrides({}, { bad: 'data' }, mockRes, 'user-default');
    expect(result.merged).toBeUndefined();
    expect(mockSendError).toHaveBeenCalledWith(mockRes, {
      error: 'VALIDATION',
      message: 'Invalid config format',
    });
  });

  it('should propagate disallowed merge reason verbatim for opt-in sharing fields', () => {
    const reason = 'Cross-channel history and shared memories can only be enabled in user settings';
    mockMerge.mockReturnValue({ ok: false, kind: 'disallowed', reason });

    const result = mergeAndValidateOverrides(
      {},
      { crossChannelHistoryEnabled: true },
      mockRes,
      'personality'
    );
    expect(mockMerge).toHaveBeenCalledWith({}, { crossChannelHistoryEnabled: true }, 'personality');
    expect(result.merged).toBeUndefined();
    expect(result.prismaValue).toBeUndefined();
    expect(mockSendError).toHaveBeenCalledWith(mockRes, {
      error: 'VALIDATION',
      message: reason,
    });
  });

  it('should propagate disallowed merge reason verbatim for admin-only fields', () => {
    const reason = 'Voice transcription can only be configured in admin settings';
    mockMerge.mockReturnValue({ ok: false, kind: 'disallowed', reason });

    const result = mergeAndValidateOverrides(
      {},
      { voiceTranscriptionEnabled: false },
      mockRes,
      'user-default'
    );
    expect(mockMerge).toHaveBeenCalledWith(
      {},
      { voiceTranscriptionEnabled: false },
      'user-default'
    );
    expect(result.merged).toBeUndefined();
    expect(result.prismaValue).toBeUndefined();
    expect(mockSendError).toHaveBeenCalledWith(mockRes, {
      error: 'VALIDATION',
      message: reason,
    });
  });
});

describe('getValidatedPersonalityId', () => {
  beforeEach(() => vi.resetAllMocks());

  const VALID_UUID = '123e4567-e89b-42d3-a456-426614174000';
  const asReq = (personalityId: unknown): Request =>
    ({ params: { personalityId } }) as unknown as Request;
  const res = {} as Response;

  it('returns a well-formed uuid untouched', () => {
    expect(getValidatedPersonalityId(asReq(VALID_UUID), res)).toBe(VALID_UUID);
    expect(mockSendError).not.toHaveBeenCalled();
  });

  it('sends a validation error and returns null for a malformed id', () => {
    expect(getValidatedPersonalityId(asReq('not-a-uuid'), res)).toBeNull();
    expect(mockSendError).toHaveBeenCalledWith(
      res,
      expect.objectContaining({ error: 'VALIDATION' })
    );
  });
});

describe('validatePersonalityIdValue', () => {
  beforeEach(() => vi.resetAllMocks());

  const VALID_UUID = '123e4567-e89b-42d3-a456-426614174000';
  const res = {} as Response;

  it('returns a well-formed uuid untouched', () => {
    expect(validatePersonalityIdValue(VALID_UUID, res)).toBe(VALID_UUID);
    expect(mockSendError).not.toHaveBeenCalled();
  });

  it('sends a validation error and returns null for a malformed id', () => {
    expect(validatePersonalityIdValue('not-a-uuid', res)).toBeNull();
    expect(mockSendError).toHaveBeenCalledWith(
      res,
      expect.objectContaining({ error: 'VALIDATION' })
    );
  });
});
