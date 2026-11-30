/**
 * Tests for the `--report-file` helpers: the pure summary/text builders, the
 * sidecar parser, and the file writer (real files in a scratch dir).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildHealthReportText,
  buildHealthSummary,
  parseHealthSummary,
  writeHealthReportFiles,
  type HealthSummaryJson,
} from './health-report-file.js';

const SUMMARY: HealthSummaryJson = {
  overall: 'fail',
  measuredRef: '_Measured: origin/develop @ deadbee_',
  tools: [
    { tool: 'a', status: 'ok', findings: 0 },
    { tool: 'b', status: 'warn', findings: 2 },
    { tool: 'c', status: 'broken', findings: null },
  ],
};

describe('buildHealthSummary', () => {
  it('maps results to rows, a null summary becoming a broken row with null findings', () => {
    const summary = buildHealthSummary(
      {
        overall: 'fail',
        results: [
          { tool: 'a', summary: { status: 'ok', findings: 0 } },
          { tool: 'b', summary: { status: 'warn', findings: 2 } },
          { tool: 'c', summary: null },
        ],
      },
      '_Measured: origin/develop @ deadbee_'
    );

    expect(summary).toEqual(SUMMARY);
  });

  it('keeps a null measured ref as null', () => {
    expect(buildHealthSummary({ overall: 'ok', results: [] }, null).measuredRef).toBeNull();
  });
});

describe('buildHealthReportText', () => {
  it('joins the printed sections with newlines and ends with one', () => {
    expect(buildHealthReportText(['## h', '', 'body'])).toBe('## h\n\nbody\n');
  });
});

describe('parseHealthSummary', () => {
  it('round-trips a well-formed summary', () => {
    expect(parseHealthSummary(JSON.stringify(SUMMARY))).toEqual(SUMMARY);
  });

  it.each([
    ['not json', '{oops'],
    ['an array', '[]'],
    ['null', 'null'],
    ['an unknown overall', JSON.stringify({ ...SUMMARY, overall: 'great' })],
    ['a missing tools list', JSON.stringify({ overall: 'ok', measuredRef: null })],
    ['an empty tools list', JSON.stringify({ ...SUMMARY, tools: [] })],
    ['a non-string measuredRef', JSON.stringify({ ...SUMMARY, measuredRef: 3 })],
    // JSON.stringify drops the undefined value, so the key is absent entirely
    // (undefined is neither null nor string — rejected like any other type).
    ['a missing measuredRef key', JSON.stringify({ ...SUMMARY, measuredRef: undefined })],
    [
      'an unknown tool status',
      JSON.stringify({ ...SUMMARY, tools: [{ tool: 'a', status: 'meh', findings: 0 }] }),
    ],
    [
      'a tool row missing findings',
      JSON.stringify({ ...SUMMARY, tools: [{ tool: 'a', status: 'ok' }] }),
    ],
  ])('returns null for %s', (_label, raw) => {
    expect(parseHealthSummary(raw)).toBeNull();
  });
});

describe('writeHealthReportFiles', () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), 'health-report-file-'));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it('writes the Markdown to the path and the sidecar to <path>.json', () => {
    const target = path.join(scratch, 'r.md');

    writeHealthReportFiles(target, '## h\n', SUMMARY);

    expect(readFileSync(target, 'utf-8')).toBe('## h\n');
    expect(parseHealthSummary(readFileSync(`${target}.json`, 'utf-8'))).toEqual(SUMMARY);
  });
});
