import { describe, it, expect } from 'vitest';
import { reportExcerpt, REPORT_EXCERPT_MAX } from './report-excerpt.js';

describe('reportExcerpt', () => {
  it('leaves short text unchanged', () => {
    expect(reportExcerpt('const a = 1;')).toBe('const a = 1;');
  });

  it('collapses whitespace runs, including newlines, to one space', () => {
    expect(reportExcerpt('a  b\n\n\tc')).toBe('a b c');
  });

  it('cuts text longer than the default max to exactly 40 chars ending in an ellipsis', () => {
    const long = 'x'.repeat(REPORT_EXCERPT_MAX + 10);
    const result = reportExcerpt(long);
    expect(REPORT_EXCERPT_MAX).toBe(40);
    expect(result).toHaveLength(40);
    expect(result.endsWith('…')).toBe(true);
    expect(result).toBe(`${'x'.repeat(39)}…`);
  });

  it('leaves text of exactly the default max unchanged', () => {
    const exact = 'y'.repeat(REPORT_EXCERPT_MAX);
    expect(reportExcerpt(exact)).toBe(exact);
  });

  it('honours a custom max', () => {
    expect(reportExcerpt('abcdefghij', 5)).toBe('abcd…');
    expect(reportExcerpt('abcde', 5)).toBe('abcde');
  });
});
