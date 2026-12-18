/**
 * JSONL reading for the prompt-replay run-dir artifacts (arm rows, judgments).
 *
 * A run killed mid-append leaves a TRUNCATED TRAILING line; resume and score
 * must survive it — the intact rows still carry the run's state. A malformed
 * line BEFORE the tail still throws: corruption is not truncation.
 */

import { existsSync, readFileSync } from 'node:fs';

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
