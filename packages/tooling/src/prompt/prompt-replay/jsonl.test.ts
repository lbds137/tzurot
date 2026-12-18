import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readJsonlRows } from './jsonl.js';

interface Row {
  key: string;
}

describe('readJsonlRows', () => {
  let workDir: string;

  it('parses every intact row', () => {
    workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-jsonl-'));
    const file = join(workDir, 'rows.jsonl');
    writeFileSync(file, '{"key":"a"}\n{"key":"b"}\n');
    expect(readJsonlRows<Row>(file)).toEqual([{ key: 'a' }, { key: 'b' }]);
    rmSync(workDir, { recursive: true, force: true });
  });

  it('a missing file yields no rows', () => {
    expect(readJsonlRows(join(tmpdir(), 'no-such-file.jsonl'))).toEqual([]);
  });

  it('a truncated trailing line is dropped with one warn — a killed run resumes from disk', () => {
    workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-jsonl-'));
    const file = join(workDir, 'rows.jsonl');
    writeFileSync(file, '{"key":"a"}\n{"key":"b"'); // second row killed mid-write
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(readJsonlRows<Row>(file)).toEqual([{ key: 'a' }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('truncated trailing line');
    rmSync(workDir, { recursive: true, force: true });
  });

  it('a malformed line BEFORE the tail still throws — corruption is not truncation', () => {
    workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-jsonl-'));
    const file = join(workDir, 'rows.jsonl');
    writeFileSync(file, '{"key":"a"}\nnot json\n{"key":"c"}\n');
    expect(() => readJsonlRows<Row>(file)).toThrow();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('does not mutate the file when dropping the trailing line', () => {
    workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-jsonl-'));
    const file = join(workDir, 'rows.jsonl');
    writeFileSync(file, '{"key":"a"}\n{"key":"b"');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    readJsonlRows<Row>(file);
    expect(readFileSync(file, 'utf-8')).toBe('{"key":"a"}\n{"key":"b"');
    rmSync(workDir, { recursive: true, force: true });
  });
});
