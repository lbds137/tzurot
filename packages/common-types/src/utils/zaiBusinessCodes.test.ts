import { describe, it, expect } from 'vitest';
import { classifyZaiBusinessError, describeZaiFailureChain } from './zaiBusinessCodes.js';

function zaiError(code: number): Error {
  // Message-shape fallback: the body folded into the message text.
  return new Error(`429 {"error":{"code":"${code}","message":"limit"}}`);
}

class SdkShapeApiError extends Error {
  readonly code: unknown;
  readonly error: unknown;

  constructor(status: number, body: { code?: unknown; message: string }) {
    super(`${status} ${body.message}`);
    this.code = body.code;
    this.error = body;
  }
}

function sdkRateLimitError(code: unknown, message = 'Usage limit reached'): SdkShapeApiError {
  return new SdkShapeApiError(429, { code, message });
}

class RetryLikeError extends Error {
  readonly lastError: unknown;

  constructor(message: string, lastError: unknown) {
    super(message);
    this.lastError = lastError;
  }
}

describe('classifyZaiBusinessError', () => {
  it.each([1302, 1305, 1313])(
    'classifies busy code %i from parsed JSON object and message',
    code => {
      expect(classifyZaiBusinessError({ error: { code: String(code), message: 'busy' } })).toBe(
        'busy'
      );
      expect(classifyZaiBusinessError({ code })).toBe('busy');
      expect(classifyZaiBusinessError(zaiError(code))).toBe('busy');
    }
  );

  it.each([1308, 1310, 1316, 1317, 1318, 1319, 1320, 1321])(
    'classifies window-exhausted code %i from object and message',
    code => {
      expect(classifyZaiBusinessError({ error: { code } })).toBe('window-exhausted');
      expect(classifyZaiBusinessError(zaiError(code))).toBe('window-exhausted');
    }
  );

  it.each([1113, 1309])('classifies account-problem code %i from structured fields only', code => {
    expect(classifyZaiBusinessError({ code })).toBe('account-problem');
    expect(classifyZaiBusinessError({ error: { code: String(code) } })).toBe('account-problem');
    expect(classifyZaiBusinessError(sdkRateLimitError(code))).toBe('account-problem');
    expect(classifyZaiBusinessError(zaiError(code))).toBeNull();
    expect(classifyZaiBusinessError(`{"code":"${code}"}`)).toBeNull();
    expect(classifyZaiBusinessError(new Error(`429 {"code":${code}}`))).toBeNull();
  });

  it('yields no class for an account code in a message with no code field or plain string', () => {
    expect(classifyZaiBusinessError(new Error('{"code":1113} arrears'))).toBeNull();
    expect(classifyZaiBusinessError(new Error('{"code":1309} disabled'))).toBeNull();
    expect(classifyZaiBusinessError('{"code":1309}')).toBeNull();
    expect(classifyZaiBusinessError('{"code":1113}')).toBeNull();
  });

  it('a message-token account code does not mask a window-exhausted field code on the same link', () => {
    const err = Object.assign(new Error('429 {"code":"1113"} Usage limit reached'), {
      error: { code: 1308 },
    });
    expect(classifyZaiBusinessError(err)).toBe('window-exhausted');
  });

  it('a structured busy .code is not overridden by a message-token window code on the same link', () => {
    const err = Object.assign(new Error('429 {"code":"1308"} Rate limited'), { code: 1302 });
    expect(classifyZaiBusinessError(err)).toBe('busy');
  });

  it('an unclassified structured four-digit .code still suppresses message tokens on its link', () => {
    const err = Object.assign(new Error('429 {"code":"1308"} Rate limited'), { code: 9999 });
    expect(classifyZaiBusinessError(err)).toBeNull();
  });

  it('handles an unquoted numeric code field', () => {
    expect(classifyZaiBusinessError(new Error('{"code": 1308, "msg": "x"}'))).toBe(
      'window-exhausted'
    );
  });

  it('returns null for unknown codes, codeless errors, primitives, and object-valued codes', () => {
    expect(classifyZaiBusinessError(zaiError(9999))).toBeNull();
    expect(classifyZaiBusinessError(new Error('plain 429 too many requests'))).toBeNull();
    expect(classifyZaiBusinessError('not even an error')).toBeNull();
    expect(classifyZaiBusinessError(null)).toBeNull();
    expect(classifyZaiBusinessError(42)).toBeNull();
    expect(classifyZaiBusinessError({ code: { nested: 1308 } })).toBeNull();
    expect(classifyZaiBusinessError({ code: true })).toBeNull();
  });

  it.each([
    ['a Node-style Error code', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    [
      'a Node-style Error code wrapped as lastError',
      new RetryLikeError(
        'failed',
        Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      ),
    ],
  ])('returns null for %s', (_label, error) => {
    expect(classifyZaiBusinessError(error)).toBeNull();
  });

  it('does not false-match bare numbers outside a code field', () => {
    expect(classifyZaiBusinessError(new Error('took 1308 ms and failed'))).toBeNull();
  });

  it('ignores a longer 5-digit code rather than misreading its 4-digit prefix', () => {
    expect(classifyZaiBusinessError(zaiError(13080))).toBeNull();
    const err = Object.assign(new Error('429 Usage limit reached'), { code: '13080' });
    expect(classifyZaiBusinessError(err)).toBeNull();
  });

  it('classifies 1301 as content-refused (object, message, and wrapped)', () => {
    expect(classifyZaiBusinessError({ error: { code: '1301' } })).toBe('content-refused');
    expect(classifyZaiBusinessError(zaiError(1301))).toBe('content-refused');
    expect(classifyZaiBusinessError(new RetryLikeError('failed', zaiError(1301)))).toBe(
      'content-refused'
    );
  });

  it('unwraps a RetryError-like lastError (including string body) and stops on null lastError', () => {
    expect(
      classifyZaiBusinessError(new RetryLikeError('failed after 3 attempts', zaiError(1308)))
    ).toBe('window-exhausted');
    expect(
      classifyZaiBusinessError(new RetryLikeError('failed after 3 attempts', zaiError(1113)))
    ).toBeNull();
    expect(
      classifyZaiBusinessError(
        new RetryLikeError('failed after 3 attempts', sdkRateLimitError(1113))
      )
    ).toBe('account-problem');
    expect(classifyZaiBusinessError(new RetryLikeError('x', '429 {"code":"1308"}'))).toBe(
      'window-exhausted'
    );

    // Null lastError ends the walk rather than falling back to cause.
    const withNullLastError = Object.assign(
      new Error('retry failed', { cause: sdkRateLimitError(1308) }),
      {
        lastError: null,
      }
    );
    expect(classifyZaiBusinessError(withNullLastError)).toBeNull();

    // Undefined lastError falls back to cause.
    const withUndefLastError = Object.assign(
      new Error('retry failed', { cause: sdkRateLimitError(1308) }),
      { lastError: undefined }
    );
    expect(classifyZaiBusinessError(withUndefLastError)).toBe('window-exhausted');
  });

  it('unwraps an Error.cause chain and terminates on cyclic causes', () => {
    const wrapper = new Error('upstream call failed');
    wrapper.cause = zaiError(1310);
    expect(classifyZaiBusinessError(wrapper)).toBe('window-exhausted');

    const first = new Error('first');
    const second = new Error('second');
    first.cause = second;
    second.cause = first;
    expect(classifyZaiBusinessError(first)).toBeNull();
  });

  it('ranks account-problem > window-exhausted > busy > content-refused across wrappers and within a link', () => {
    const innerAccount = Object.assign(new Error('429'), { error: { code: 1113 } });
    const outerBusy = Object.assign(new Error('429', { cause: innerAccount }), { code: 1302 });
    expect(classifyZaiBusinessError(outerBusy)).toBe('account-problem');

    const outerExhausted = new Error('{"code":"1308"}');
    outerExhausted.cause = sdkRateLimitError(1113);
    expect(classifyZaiBusinessError(outerExhausted)).toBe('account-problem');

    const outerBusyMsg = new Error('{"code":"1302"}');
    outerBusyMsg.cause = sdkRateLimitError(1308);
    expect(classifyZaiBusinessError(outerBusyMsg)).toBe('window-exhausted');

    expect(classifyZaiBusinessError(new Error('{"code":"1302"} ... {"code":"1308"}'))).toBe(
      'window-exhausted'
    );

    const sameLink = Object.assign(new Error('429 Usage limit reached'), {
      code: 1302,
      error: { code: 1308 },
    });
    expect(classifyZaiBusinessError(sameLink)).toBe('window-exhausted');
  });

  it('handles SDK-shaped errors, unclassified shadowing, and string .error fallback', () => {
    const err = sdkRateLimitError(1308);
    expect(err.message).not.toContain('"code":');
    expect(classifyZaiBusinessError(err)).toBe('window-exhausted');
    expect(classifyZaiBusinessError(new RetryLikeError('op failed', err))).toBe('window-exhausted');

    const nestedAccount = Object.assign(new Error('429 Account in arrears'), {
      error: { code: 1113 },
    });
    expect(classifyZaiBusinessError(nestedAccount)).toBe('account-problem');

    const outerNullMsg = new Error('upstream failed {"code":9999}');
    outerNullMsg.cause = sdkRateLimitError(1308);
    expect(classifyZaiBusinessError(outerNullMsg)).toBe('window-exhausted');

    const unclassifiedFourDigit = Object.assign(new Error('429 Usage limit reached'), {
      code: 9999,
      error: { code: 1308 },
    });
    expect(classifyZaiBusinessError(unclassifiedFourDigit)).toBe('window-exhausted');

    const nonFourDigitString = Object.assign(new Error('429 Usage limit reached'), {
      code: 'rate_limit_exceeded',
      error: { code: 1308 },
    });
    expect(classifyZaiBusinessError(nonFourDigitString)).toBe('window-exhausted');

    const stringErrorFallback = Object.assign(new Error('429 {"code":"1308","message":"limit"}'), {
      error: 'limit',
    });
    expect(classifyZaiBusinessError(stringErrorFallback)).toBe('window-exhausted');
  });

  it('bounds the walk to MAX_UNWRAP_HOPS (5) links', () => {
    let fifth: Error = sdkRateLimitError(1308);
    for (let i = 0; i < 4; i++) {
      const wrapper = new Error(`wrap ${i}`);
      wrapper.cause = fifth;
      fifth = wrapper;
    }
    expect(classifyZaiBusinessError(fifth)).toBe('window-exhausted');

    let sixth: Error = sdkRateLimitError(1308);
    for (let i = 0; i < 5; i++) {
      const wrapper = new Error(`wrap ${i}`);
      wrapper.cause = sixth;
      sixth = wrapper;
    }
    expect(classifyZaiBusinessError(sixth)).toBeNull();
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

  it.each([
    ['ECONNRESET', 'other-string'],
    ['rate_limit_exceeded', 'other-string'],
    [1999, 'four-digit'],
    [42, 'other-number'],
    [true, 'other'],
    [{}, 'other'],
    [null, 'none'],
  ])('classifies code shape %j as %s', (code, codeKind) => {
    expect(describeZaiFailureChain({ code })).toEqual({ status: undefined, codeKind });
  });
});
