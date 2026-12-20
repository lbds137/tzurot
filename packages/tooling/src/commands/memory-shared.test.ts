import { describe, it, expect } from 'vitest';
import { UsageError } from '../utils/errors.js';
import {
  ENV_OPTION,
  ENV_OPTION_DEFAULT,
  OUT_OPTION,
  parsePositiveIntOption,
} from './memory-shared.js';

describe('memory-shared', () => {
  it('exports the shared option flags and defaults', () => {
    expect(ENV_OPTION).toBe('--env <env>');
    expect(ENV_OPTION_DEFAULT).toEqual({ default: 'dev' });
    expect(OUT_OPTION).toBe('--out <dir>');
  });

  it('returns undefined when flag is absent and parses positive integers', () => {
    expect(parsePositiveIntOption(undefined, '--limit')).toBeUndefined();
    expect(parsePositiveIntOption('12', '--limit')).toBe(12);
    expect(parsePositiveIntOption(5, '--sample')).toBe(5);
  });

  it('rejects zero, negative, or non-integer values with UsageError', () => {
    expect(() => parsePositiveIntOption('0', '--limit')).toThrow(UsageError);
    expect(() => parsePositiveIntOption('-3', '--limit')).toThrow(UsageError);
    expect(() => parsePositiveIntOption('abc', '--limit')).toThrow(UsageError);
  });
});
