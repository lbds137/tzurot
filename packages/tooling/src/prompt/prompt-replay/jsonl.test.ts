import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readJsonlRows, repairJsonlTail } from './jsonl.js';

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

describe('repairJsonlTail', () => {
  let workDir: string;

  function tempFile(content: string): string {
    workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-jsonl-'));
    const file = join(workDir, 'rows.jsonl');
    writeFileSync(file, content); // an empty content creates an empty file
    return file;
  }

  function cleanup(): void {
    rmSync(workDir, { recursive: true, force: true });
  }

  it('a file ending mid-line is truncated back to the last newline', () => {
    const file = tempFile('{"key":"a"}\n{"key":"b"');
    repairJsonlTail(file);
    expect(readFileSync(file, 'utf-8')).toBe('{"key":"a"}\n');
    cleanup();
  });

  it('a file holding ONLY a fragment truncates to empty', () => {
    const file = tempFile('{"key":"b"');
    repairJsonlTail(file);
    expect(readFileSync(file, 'utf-8')).toBe('');
    cleanup();
  });

  it('a complete file is a no-op', () => {
    const file = tempFile('{"key":"a"}\n{"key":"b"}\n');
    repairJsonlTail(file);
    expect(readFileSync(file, 'utf-8')).toBe('{"key":"a"}\n{"key":"b"}\n');
    cleanup();
  });

  it('an empty file is a no-op', () => {
    const file = tempFile('');
    repairJsonlTail(file);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf-8')).toBe('');
    cleanup();
  });

  it('a missing file is a no-op', () => {
    expect(() => repairJsonlTail(join(tmpdir(), 'no-such-file.jsonl'))).not.toThrow();
  });

  it('truncates byte-accurately when multi-byte UTF-8 appears before and after the last newline', () => {
    const file = tempFile('{"key":"café — 🔥"}\n{"key":"partial 日本');
    repairJsonlTail(file);
    expect(readFileSync(file, 'utf-8')).toBe('{"key":"café — 🔥"}\n');
    cleanup();
  });

  it('truncates a complete-but-unterminated final JSON line back to the previous newline', () => {
    const file = tempFile('{"key":"a"}\n{"key":"b"}');
    repairJsonlTail(file);
    expect(readFileSync(file, 'utf-8')).toBe('{"key":"a"}\n');
    cleanup();
  });
});
