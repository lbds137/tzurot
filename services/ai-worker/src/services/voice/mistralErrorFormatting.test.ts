import { describe, it, expect } from 'vitest';
import {
  defineNonEnumerableDetail,
  describeResponseShape,
  MISTRAL_ERROR_LIMITS,
  summarizeMistralErrorBody,
} from './mistralErrorFormatting.js';

const SECRET_MARKER = 'SECRET_MARKER_1993';

describe('summarizeMistralErrorBody', () => {
  it('formats top-level type and message', () => {
    const body = JSON.stringify({
      type: 'invalid_request_error',
      message: 'Voice not found',
      extra: SECRET_MARKER,
    });
    const summary = summarizeMistralErrorBody(body, 'Bad Request');
    expect(summary).toBe('invalid_request_error: Voice not found');
    expect(summary).not.toContain(SECRET_MARKER);
  });

  it('formats nested error.type and error.message', () => {
    const body = JSON.stringify({
      error: {
        type: 'rate_limit_exceeded',
        message: 'Too many requests',
        payload: SECRET_MARKER,
      },
    });
    const summary = summarizeMistralErrorBody(body);
    expect(summary).toBe('rate_limit_exceeded: Too many requests');
    expect(summary).not.toContain(SECRET_MARKER);
  });

  it('formats top-level string detail', () => {
    const body = JSON.stringify({
      detail: 'Unauthorized request',
      raw: SECRET_MARKER,
    });
    const summary = summarizeMistralErrorBody(body);
    expect(summary).toBe('Unauthorized request');
    expect(summary).not.toContain(SECRET_MARKER);
  });

  it('formats FastAPI validation array using only detail[0].type and detail[0].msg (never input or ctx)', () => {
    const body = JSON.stringify({
      detail: [
        {
          type: 'string_too_long',
          msg: 'String should have at most 500 characters',
          input: SECRET_MARKER,
          ctx: { extra: SECRET_MARKER },
        },
      ],
    });
    const summary = summarizeMistralErrorBody(body);
    expect(summary).toBe('string_too_long: String should have at most 500 characters');
    expect(summary).not.toContain(SECRET_MARKER);
  });

  it('returns type alone when message is absent', () => {
    expect(summarizeMistralErrorBody(JSON.stringify({ type: 'rate_limit_exceeded' }))).toBe(
      'rate_limit_exceeded'
    );
    expect(summarizeMistralErrorBody(JSON.stringify({ error: { type: 'server_error' } }))).toBe(
      'server_error'
    );
    expect(summarizeMistralErrorBody(JSON.stringify({ detail: [{ type: 'value_error' }] }))).toBe(
      'value_error'
    );
  });

  it('returns message alone when type is absent', () => {
    expect(summarizeMistralErrorBody(JSON.stringify({ message: 'Something went wrong' }))).toBe(
      'Something went wrong'
    );
    expect(
      summarizeMistralErrorBody(JSON.stringify({ error: { message: 'Nested failure' } }))
    ).toBe('Nested failure');
    expect(summarizeMistralErrorBody(JSON.stringify({ detail: [{ msg: 'Field required' }] }))).toBe(
      'Field required'
    );
  });

  it('normalizes whitespace runs in type, message, and statusText', () => {
    const body = JSON.stringify({
      type: '  bad_\n\trequest  ',
      message: '  line one\n\n  line\t\ttwo   ',
    });
    expect(summarizeMistralErrorBody(body)).toBe('bad_ request: line one line two');
    expect(summarizeMistralErrorBody('not json', '  Bad\n\tGateway  ')).toBe('Bad Gateway');
  });

  it('caps overlong type and message to MISTRAL_ERROR_LIMITS', () => {
    const longType = `${'t'.repeat(MISTRAL_ERROR_LIMITS.MAX_TYPE_LENGTH + 10)}${SECRET_MARKER}`;
    const longMessage = `${'m'.repeat(MISTRAL_ERROR_LIMITS.MAX_MESSAGE_LENGTH + 10)}${SECRET_MARKER}`;
    const summary = summarizeMistralErrorBody(
      JSON.stringify({ type: longType, message: longMessage })
    );

    expect(summary).toBeDefined();
    const [cappedType, cappedMessage] = summary!.split(': ');
    expect(cappedType).toHaveLength(MISTRAL_ERROR_LIMITS.MAX_TYPE_LENGTH);
    expect(cappedType.endsWith('...')).toBe(true);
    expect(cappedMessage).toHaveLength(MISTRAL_ERROR_LIMITS.MAX_MESSAGE_LENGTH);
    expect(cappedMessage.endsWith('...')).toBe(true);
    expect(summary).not.toContain(SECRET_MARKER);
  });

  it('ignores non-JSON raw text and falls back to capped statusText', () => {
    const summary = summarizeMistralErrorBody(`<html>${SECRET_MARKER}</html>`, 'Bad Gateway');
    expect(summary).toBe('Bad Gateway');
    expect(summary).not.toContain(SECRET_MARKER);

    const longStatus = `${'s'.repeat(MISTRAL_ERROR_LIMITS.MAX_MESSAGE_LENGTH + 20)}${SECRET_MARKER}`;
    const cappedStatus = summarizeMistralErrorBody(SECRET_MARKER, longStatus);
    expect(cappedStatus).toHaveLength(MISTRAL_ERROR_LIMITS.MAX_MESSAGE_LENGTH);
    expect(cappedStatus?.endsWith('...')).toBe(true);
    expect(cappedStatus).not.toContain(SECRET_MARKER);
  });

  it('returns undefined for non-JSON raw text with missing or blank statusText', () => {
    expect(summarizeMistralErrorBody(SECRET_MARKER)).toBeUndefined();
    expect(summarizeMistralErrorBody(SECRET_MARKER, '')).toBeUndefined();
    expect(summarizeMistralErrorBody(SECRET_MARKER, '   \n\t  ')).toBeUndefined();
  });

  it('falls back to statusText for an empty JSON object', () => {
    expect(summarizeMistralErrorBody('{}', 'Internal Server Error')).toBe('Internal Server Error');
    expect(summarizeMistralErrorBody('{}')).toBeUndefined();
  });

  it('falls back to statusText for JSON arrays and primitives', () => {
    const payloads = [
      JSON.stringify([SECRET_MARKER]),
      JSON.stringify(SECRET_MARKER),
      JSON.stringify(42),
      JSON.stringify(true),
      JSON.stringify(null),
    ];
    for (const payload of payloads) {
      expect(summarizeMistralErrorBody(payload, 'Service Unavailable')).toBe('Service Unavailable');
      expect(summarizeMistralErrorBody(payload)).toBeUndefined();
    }
  });
});

describe('describeResponseShape', () => {
  it('lists top-level object keys and never emits property values', () => {
    const shape = describeResponseShape({
      unexpected: SECRET_MARKER,
      nested: { deeper: SECRET_MARKER },
    });
    expect(shape).toEqual({
      keys: ['unexpected', 'nested'],
      summary: 'keys: unexpected, nested',
    });
    expect(shape.summary).not.toContain(SECRET_MARKER);
  });

  it('describes an empty object as keys: (none)', () => {
    expect(describeResponseShape({})).toEqual({
      keys: [],
      summary: 'keys: (none)',
    });
  });

  it('truncates objects with more than MAX_RESPONSE_SHAPE_KEYS keys and appends ellipsis', () => {
    const obj: Record<string, string> = {};
    for (let i = 0; i < MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEYS + 5; i++) {
      obj[`k${i}`] = SECRET_MARKER;
    }
    const shape = describeResponseShape(obj);
    expect(shape.keys).toHaveLength(MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEYS);
    expect(shape.keys[0]).toBe('k0');
    expect(shape.keys[MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEYS - 1]).toBe(
      `k${MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEYS - 1}`
    );
    expect(shape.summary.endsWith(', ...')).toBe(true);
    expect(shape.summary).not.toContain(SECRET_MARKER);
  });

  it('caps individual keys longer than MAX_RESPONSE_SHAPE_KEY_LENGTH', () => {
    const longKey = `${'k'.repeat(MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEY_LENGTH + 10)}${SECRET_MARKER}`;
    const shape = describeResponseShape({ [longKey]: SECRET_MARKER });
    expect(shape.keys).toHaveLength(1);
    expect(shape.keys[0]).toHaveLength(MISTRAL_ERROR_LIMITS.MAX_RESPONSE_SHAPE_KEY_LENGTH);
    expect(shape.keys[0].endsWith('...')).toBe(true);
    expect(shape.summary).not.toContain(SECRET_MARKER);
  });

  it('normalizes whitespace-only and empty keys to (empty)', () => {
    const shape = describeResponseShape({ '   \t\n ': SECRET_MARKER, '': SECRET_MARKER });
    expect(shape).toEqual({
      keys: ['(empty)', '(empty)'],
      summary: 'keys: (empty), (empty)',
    });
    expect(shape.summary).not.toContain(SECRET_MARKER);
  });

  it('describes null, arrays, and primitives without emitting values', () => {
    expect(describeResponseShape(null)).toEqual({ keys: [], summary: 'non-object: null' });
    expect(describeResponseShape([SECRET_MARKER])).toEqual({
      keys: [],
      summary: 'non-object: array',
    });
    expect(describeResponseShape(SECRET_MARKER)).toEqual({
      keys: [],
      summary: 'non-object: string',
    });
    expect(describeResponseShape(42)).toEqual({ keys: [], summary: 'non-object: number' });
    expect(describeResponseShape(true)).toEqual({ keys: [], summary: 'non-object: boolean' });
    expect(describeResponseShape(undefined)).toEqual({
      keys: [],
      summary: 'non-object: undefined',
    });
  });
});

describe('defineNonEnumerableDetail', () => {
  it('defines a non-enumerable, non-writable, non-configurable detail property', () => {
    const target: { detail?: string } = {};
    defineNonEnumerableDetail(target, SECRET_MARKER);

    const descriptor = Object.getOwnPropertyDescriptor(target, 'detail');
    expect(descriptor).toEqual({
      value: SECRET_MARKER,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    expect(Object.keys(target)).not.toContain('detail');
    expect(target.detail).toBe(SECRET_MARKER);
  });
});
