import { describe, it, expect } from 'vitest';
import { classifyZaiBusinessError, describeZaiFailureChain } from './zaiBusinessCodes.js';

describe('classifyZaiBusinessError', () => {
  it.each([1302, 1305, 1313])('classifies busy code %i from parsed JSON object', code => {
    expect(classifyZaiBusinessError({ error: { code: String(code), message: 'busy' } })).toBe(
      'busy'
    );
    expect(classifyZaiBusinessError({ code })).toBe('busy');
  });

  it.each([1308, 1310, 1316, 1317, 1318, 1319, 1320, 1321])(
    'classifies window-exhausted code %i',
    code => {
      expect(classifyZaiBusinessError({ error: { code } })).toBe('window-exhausted');
    }
  );

  it.each([1113, 1309])('classifies account-problem code %i from structured fields only', code => {
    expect(classifyZaiBusinessError({ code })).toBe('account-problem');
    expect(classifyZaiBusinessError({ error: { code: String(code) } })).toBe('account-problem');
    expect(classifyZaiBusinessError(`{"code":"${code}"}`)).toBeNull();
    expect(classifyZaiBusinessError(new Error(`429 {"code":${code}}`))).toBeNull();
  });

  it('classifies content-refused code 1301', () => {
    expect(classifyZaiBusinessError({ error: { code: '1301' } })).toBe('content-refused');
  });

  it('ranks account-problem > window-exhausted > busy > content-refused across wrappers', () => {
    const innerAccount = Object.assign(new Error('429'), { error: { code: 1113 } });
    const outerBusy = Object.assign(new Error('429', { cause: innerAccount }), { code: 1302 });
    expect(classifyZaiBusinessError(outerBusy)).toBe('account-problem');

    const innerWindow = Object.assign(new Error('429'), { code: 1308 });
    const retryLike = Object.assign(new Error('retry failed'), { lastError: innerWindow });
    expect(classifyZaiBusinessError(retryLike)).toBe('window-exhausted');
  });
});

describe('describeZaiFailureChain', () => {
  it('reports first numeric status and code shape without exposing the code value', () => {
    const inner = { status: 429, error: { code: '1113' } };
    const outer = Object.assign(new Error('wrapped', { cause: inner }), { code: 'BAD' });
    expect(describeZaiFailureChain(outer)).toEqual({ status: 429, codeKind: 'other-string' });
  });

  it('returns none when no code is present', () => {
    expect(describeZaiFailureChain(new Error('plain'))).toEqual({
      status: undefined,
      codeKind: 'none',
    });
  });
});
