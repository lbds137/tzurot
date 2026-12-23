/**
 * Half-finished epics table (`planning/cold/queue.md`)
 *
 * `planning/cold/queue.md` tracks epics with shipped work and a remaining slice
 * that currently hold no active slot under a `### Half-finished` heading. Each
 * row assigns the remainder to one of three bins:
 *  - `gated` — blocked on a named trigger
 *  - `owner` — waiting on an owner decision
 *  - `pivoted` (or `pivoted → <disposition>`) — slot moved on; drain remainder
 *
 * `backlogLint` gates on the section and table existing whenever
 * `planning/cold/queue.md` is present, and checks that every row has four
 * columns, a non-empty Epic cell, and a valid bin. `backlogDigest` loads the
 * parsed rows and renders them after the Owner queue so half-finished epics
 * stay visible at session start.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PLANNING_DIR } from './boardPaths.js';

/** Repo-relative path of the cold theme queue. */
export const QUEUE_REL_PATH = `${PLANNING_DIR}/cold/queue.md`;

/** Accepted base bin names for Half-finished table rows. */
export const HALF_FINISHED_BINS = ['gated', 'owner', 'pivoted'] as const;

/** Base bin classification for a Half-finished epic row. */
export type HalfFinishedBin = (typeof HALF_FINISHED_BINS)[number];

/** One parsed row from the `### Half-finished` markdown table. */
export interface HalfFinishedRow {
  readonly epic: string;
  readonly remainder: string;
  readonly bin: string;
  readonly baseBin: HalfFinishedBin | null;
  readonly trigger: string;
}

/** Result of parsing the `### Half-finished` section from `queue.md`. */
export interface HalfFinishedParseResult {
  readonly sectionFound: boolean;
  readonly tableFound: boolean;
  readonly headerValid: boolean;
  readonly headerCells: readonly string[];
  readonly rows: readonly HalfFinishedRow[];
  readonly malformedRows: readonly string[];
}

const HALF_FINISHED_HEADING_PATTERN = /^###\s+Half-finished\b/i;
const SECTION_BOUNDARY_HEADING_PATTERN = /^#{1,3}\s/;
const TABLE_SEPARATOR_CELL_PATTERN = /^:?-+:?$/;
const PIVOTED_DISPOSITION_PATTERN = /^pivoted\s*(?:→|->)\s*\S/;
const EXPECTED_HEADER_COLUMNS = ['epic', 'remainder', 'bin', 'trigger / disposition'] as const;
const EXPECTED_COLUMNS = EXPECTED_HEADER_COLUMNS.length;

/**
 * Parse a `Bin` cell into its base bin (`gated`, `owner`, or `pivoted`), or
 * `null` when unrecognized. Accepts exact lowercase base names and
 * `pivoted → <disposition>` / `pivoted -> <disposition>` forms.
 */
export function parseHalfFinishedBin(rawBin: string): HalfFinishedBin | null {
  const trimmed = rawBin.trim();
  for (const bin of HALF_FINISHED_BINS) {
    if (trimmed === bin) {
      return bin;
    }
  }
  if (PIVOTED_DISPOSITION_PATTERN.test(trimmed)) {
    return 'pivoted';
  }
  return null;
}

function countBacktickRun(text: string, start: number): number {
  let run = 1;
  while (start + run < text.length && text[start + run] === '`') {
    run += 1;
  }
  return run;
}

function nextBacktickState(openTicks: number, run: number): number {
  if (openTicks === 0) {
    return run;
  }
  return openTicks === run ? 0 : openTicks;
}

/**
 * Split a trimmed markdown table line (`| a | b |`) into trimmed cell values.
 * Splits only on unescaped `|` outside backtick code spans; outside backticks
 * `\|` appends a literal `|`, while inside backticks `|` and `\` stay literal.
 */
function splitTableCells(trimmedLine: string): string[] {
  const inner = trimmedLine.slice(1, -1);
  const cells: string[] = [];
  let current = '';
  let openTicks = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '`') {
      const run = countBacktickRun(inner, i);
      current += '`'.repeat(run);
      openTicks = nextBacktickState(openTicks, run);
      i += run - 1;
      continue;
    }
    if (openTicks === 0 && ch === '\\' && inner[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (openTicks === 0 && ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isPipeTableLine(trimmedLine: string): boolean {
  return trimmedLine.length >= 2 && trimmedLine.startsWith('|') && trimmedLine.endsWith('|');
}

/**
 * Collect the first contiguous block of pipe-delimited table lines in
 * `sectionLines`, stopping at the first non-table line once collection starts
 * so a second table in the same section is never merged.
 */
function extractFirstTableLines(sectionLines: readonly string[]): string[] {
  const tableLines: string[] = [];
  for (const rawLine of sectionLines) {
    const trimmed = rawLine.trim();
    if (isPipeTableLine(trimmed)) {
      tableLines.push(trimmed);
    } else if (tableLines.length > 0) {
      break;
    }
  }
  return tableLines;
}

function hasExpectedHeader(headerCells: readonly string[]): boolean {
  return (
    headerCells.length === EXPECTED_HEADER_COLUMNS.length &&
    headerCells.every((cell, index) => cell.toLowerCase() === EXPECTED_HEADER_COLUMNS[index])
  );
}

/**
 * Extract the `### Half-finished` markdown table from `queue.md` content.
 * Stops scanning at the next `#`, `##`, or `###` heading (or EOF).
 */
export function parseHalfFinishedSection(queueMd: string): HalfFinishedParseResult {
  const lines = queueMd.split(/\r?\n/);
  const headingIndex = lines.findIndex(line => HALF_FINISHED_HEADING_PATTERN.test(line));
  if (headingIndex === -1) {
    return {
      sectionFound: false,
      tableFound: false,
      headerValid: false,
      headerCells: [],
      rows: [],
      malformedRows: [],
    };
  }

  const sectionLines: string[] = [];
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (SECTION_BOUNDARY_HEADING_PATTERN.test(line)) {
      break;
    }
    sectionLines.push(line);
  }

  const tableLines = extractFirstTableLines(sectionLines);
  if (tableLines.length < 2) {
    return {
      sectionFound: true,
      tableFound: false,
      headerValid: false,
      headerCells: [],
      rows: [],
      malformedRows: [],
    };
  }

  const separatorCells = splitTableCells(tableLines[1]);
  const hasValidSeparator =
    separatorCells.length > 0 &&
    separatorCells.every(cell => TABLE_SEPARATOR_CELL_PATTERN.test(cell));
  if (!hasValidSeparator) {
    return {
      sectionFound: true,
      tableFound: false,
      headerValid: false,
      headerCells: [],
      rows: [],
      malformedRows: [],
    };
  }

  const headerCells = splitTableCells(tableLines[0]);
  if (!hasExpectedHeader(headerCells)) {
    return {
      sectionFound: true,
      tableFound: true,
      headerValid: false,
      headerCells,
      rows: [],
      malformedRows: [],
    };
  }

  const rows: HalfFinishedRow[] = [];
  const malformedRows: string[] = [];
  for (const line of tableLines.slice(2)) {
    const cells = splitTableCells(line);
    if (cells.length !== EXPECTED_COLUMNS) {
      malformedRows.push(line);
      continue;
    }
    rows.push({
      epic: cells[0],
      remainder: cells[1],
      bin: cells[2],
      baseBin: parseHalfFinishedBin(cells[2]),
      trigger: cells[3],
    });
  }

  return {
    sectionFound: true,
    tableFound: true,
    headerValid: true,
    headerCells,
    rows,
    malformedRows,
  };
}

/**
 * Structural problems in `queue.md`'s `### Half-finished` section: missing
 * heading, missing markdown table, mismatched header columns, rows without 4
 * columns, empty Epic cells, or unrecognized bin values.
 */
export function checkHalfFinishedContent(queueMd: string, relPath = QUEUE_REL_PATH): string[] {
  const { sectionFound, tableFound, headerValid, headerCells, rows, malformedRows } =
    parseHalfFinishedSection(queueMd);
  if (!sectionFound) {
    return [`${relPath}: missing '### Half-finished' section`];
  }
  if (!tableFound) {
    return [`${relPath}: '### Half-finished' section has no markdown table`];
  }
  if (!headerValid) {
    return [
      `${relPath}: Half-finished table header must be 'Epic | Remainder | Bin | Trigger / disposition' ` +
        `(found '${headerCells.join(' | ')}')`,
    ];
  }

  const problems: string[] = [];
  for (const raw of malformedRows) {
    problems.push(
      `${relPath}: Half-finished row '${raw}' must have 4 columns ` +
        '(Epic | Remainder | Bin | Trigger / disposition)'
    );
  }
  for (const row of rows) {
    if (row.epic.length === 0) {
      problems.push(`${relPath}: Half-finished row has empty Epic cell`);
    }
    if (row.baseBin === null) {
      const epicLabel = row.epic.length > 0 ? row.epic : '(empty)';
      problems.push(
        `${relPath}: Half-finished row '${epicLabel}' has unknown bin '${row.bin}' — ` +
          `must be one of ${HALF_FINISHED_BINS.join(' | ')} (or 'pivoted → <disposition>')`
      );
    }
  }
  return problems;
}

/**
 * Structural problems in `planning/cold/queue.md` under `rootDir`. Returns `[]`
 * when `planning/cold/queue.md` does not exist (matching optional queue rules).
 */
export function checkHalfFinished(rootDir: string): string[] {
  const queuePath = join(rootDir, QUEUE_REL_PATH);
  if (!existsSync(queuePath)) {
    return [];
  }
  return checkHalfFinishedContent(readFileSync(queuePath, 'utf-8'), relative(rootDir, queuePath));
}

/**
 * Parsed rows from `planning/cold/queue.md`'s `### Half-finished` table, or
 * `[]` when the file, section, or table is absent.
 */
export function loadHalfFinishedRows(rootDir: string): readonly HalfFinishedRow[] {
  const queuePath = join(rootDir, QUEUE_REL_PATH);
  if (!existsSync(queuePath)) {
    return [];
  }
  return parseHalfFinishedSection(readFileSync(queuePath, 'utf-8')).rows;
}

/** Format one Half-finished row as a digest bullet line. */
export function renderHalfFinishedLine(row: HalfFinishedRow): string {
  const remainderText = row.remainder.length === 0 ? '(no remainder)' : row.remainder;
  const triggerText = row.trigger.length === 0 ? '(no trigger)' : row.trigger;
  return `- ${row.epic} [${row.bin}] — ${remainderText} → ${triggerText}`;
}
