import { describe, it, expect } from 'vitest';
import { extractStreamEntries, parseFieldPairs } from './resultsStreamParsing.js';

describe('resultsStreamParsing', () => {
  describe('extractStreamEntries', () => {
    it('returns an empty array for non-array replies', () => {
      expect(extractStreamEntries(null)).toEqual([]);
      expect(extractStreamEntries(undefined)).toEqual([]);
      expect(extractStreamEntries('not-an-array')).toEqual([]);
    });

    it('extracts valid [messageId, fields] pairs and skips malformed stream or entry shapes', () => {
      const reply = [
        'not-a-stream-tuple',
        ['job-results', 'not-an-entries-array'],
        [
          'job-results',
          [
            ['1700000000001-0', ['jobId', 'job-1']],
            ['1700000000002-0', null],
            [12345, ['jobId', 'non-string-id']],
            'not-an-entry',
          ],
        ],
      ];

      expect(extractStreamEntries(reply)).toEqual([
        ['1700000000001-0', ['jobId', 'job-1']],
        ['1700000000002-0', null],
      ]);
    });
  });

  describe('parseFieldPairs', () => {
    it('parses alternating string key/value pairs and ignores non-string or trailing entries', () => {
      const fields: unknown[] = [
        'jobId',
        'job-123',
        'result',
        '{"content":"hi"}',
        123,
        'ignored-numeric-key',
        'nonStringVal',
        456,
        'danglingKey',
      ];

      expect(parseFieldPairs(fields)).toEqual({
        jobId: 'job-123',
        result: '{"content":"hi"}',
      });
    });

    it('returns an empty object for empty field arrays', () => {
      expect(parseFieldPairs([])).toEqual({});
    });
  });
});
