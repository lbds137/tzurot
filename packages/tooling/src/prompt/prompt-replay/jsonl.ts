/**
 * JSONL reading for the prompt-replay run-dir artifacts (arm rows, judgments).
 *
 * A run killed mid-append leaves a TRUNCATED TRAILING line; resume and score
 * must survive it — the intact rows still carry the run's state. A malformed
 * line BEFORE the tail still throws: corruption is not truncation.
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  truncateSync,
} from 'node:fs';

/** Repair a JSONL file left with an unterminated trailing line (a run killed
 * mid-append): truncate back to the last `\n` so the next append lands on a
 * clean line boundary. Without this, the append glues onto the fragment — the
 * glued line is malformed and silently dropped while it is the tail (the
 * re-run's own row vanishes, on every resume), and after ANY later append it
 * sits mid-file and readJsonlRows throws for that run dir. Called before every
 * append (runner.ts's appendRow, judge.ts's appendJudgeRow); the READER keeps
 * dropping a trailing fragment with a warning and never mutates the file.
 *
 * Uses a 1-byte tail check on the fast path so intact files avoid a full
 * `readFileSync` on every append. Note: a complete-but-unterminated final JSON
 * line (for example, hand-edited without a trailing `\n`) is truncated rather
 * than preserved, because the appenders always write `${JSON.stringify(row)}\n`. */
export function repairJsonlTail(file: string): void {
  if (!existsSync(file)) return;
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return;
    const tailBuf = Buffer.allocUnsafe(1);
    readSync(fd, tailBuf, 0, 1, size - 1);
    if (tailBuf[0] === 0x0a) return;
  } finally {
    closeSync(fd);
  }
  // Byte-exact: truncateSync cuts at a byte offset, so search bytes, not chars.
  const buf = readFileSync(file);
  const lastNewline = buf.lastIndexOf(0x0a);
  truncateSync(file, lastNewline === -1 ? 0 : lastNewline + 1);
}

/** Parse a JSONL file, dropping a truncated trailing line (one console warn
 * per file) and returning the intact rows. A missing file yields no rows. */
export function readJsonlRows<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf-8');
  if (raw.trim().length === 0) return [];
  const lines = raw.trim().split('\n').filter(Boolean);
  const rows: T[] = [];
  for (const [idx, line] of lines.entries()) {
    try {
      rows.push(JSON.parse(line) as T);
    } catch (error) {
      if (idx !== lines.length - 1) throw error;
      console.warn(
        `prompt-replay: dropped a truncated trailing line in ${path} — ` +
          'the run was killed mid-append; the intact rows still resume.'
      );
    }
  }
  return rows;
}
