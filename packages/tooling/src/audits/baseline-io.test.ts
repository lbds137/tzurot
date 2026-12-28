import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeBaselineFile } from './baseline-io.js';

describe('writeBaselineFile', () => {
  let tempDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'tzurot-baseline-io-'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('does not write the file when dryRun is true', () => {
    const path = join(tempDir, 'baseline.json');
    writeBaselineFile(path, { ok: true }, true);

    expect(existsSync(path)).toBe(false);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('--dry-run: file not written.'));
  });

  it('writes pretty-printed JSON with a trailing newline', () => {
    const path = join(tempDir, 'baseline.json');
    writeBaselineFile(path, { version: 1, items: ['a'] });

    expect(readFileSync(path, 'utf-8')).toBe('{\n  "version": 1,\n  "items": [\n    "a"\n  ]\n}\n');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(path));
  });
});
