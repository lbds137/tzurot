/**
 * Holds the turn-store list in `docs/reference/architecture/turn-stores.md` to
 * the stores marked as keeping conversation content in `turnStoreTables.ts`,
 * and checks the shape of the list: its outcome words, and the files its Code
 * columns name.
 *
 * The outcomes themselves are not checked for truth; a reviewer reads them.
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';
import { CACHED, STORED } from '../test/turnStoreTables.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

const DOC = readFileSync(resolve(REPO_ROOT, 'docs/reference/architecture/turn-stores.md'), 'utf8');

const OUTCOME_WORDS = ['removed', 'rewritten', 'rebuilt', 'expires', 'partial', 'gap'];
// Every other column in the store tables holds an outcome.
const NON_OUTCOME_COLUMNS = ['Store', 'Holds', 'Code'];

type Row = { store: string; cells: string[] };
type Table = { name: string; header: string[]; rows: Row[] };

/** Splits one markdown table row into its trimmed cells. Cells never contain `|`. */
function splitRow(line: string): string[] {
  return line
    .trim()
    .slice(1, -1)
    .split('|')
    .map(cell => cell.trim());
}

function isSeparator(cells: string[]): boolean {
  return cells.every(cell => /^:?-+:?$/.test(cell));
}

function stripTicks(text: string): string {
  return text.replaceAll('`', '');
}

/** The backticked spans in a cell, without their backticks. */
function backticked(text: string): string[] {
  return text.split('`').filter((_, index) => index % 2 === 1);
}

/** The backticked word a cell opens with, or undefined when it does not open with one. */
function leadingWord(cell: string): string | undefined {
  return cell.startsWith('`') ? cell.split('`')[1] : undefined;
}

/**
 * Reads the table under `heading`. It takes every `|` line from the heading up to
 * the next `##` heading, not only the first table: the first line is the header
 * and the rest, minus the separator, are rows. A section with a second table would
 * merge it into the first.
 */
function readTable(doc: string, heading: string): Table {
  const lines = doc.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) {
    throw new Error(`turn-stores.md has no "${heading}" heading`);
  }
  const tableLines: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) {
      break;
    }
    if (line.trimStart().startsWith('|')) {
      tableLines.push(line);
    }
  }
  const [headerLine = '', ...bodyLines] = tableLines;
  const rows = bodyLines
    .map(splitRow)
    .filter(cells => !isSeparator(cells))
    .map(cells => ({ store: stripTicks(cells[0] ?? ''), cells }));
  return { name: heading.slice('## '.length), header: splitRow(headerLine), rows };
}

const POSTGRES = readTable(DOC, '## Postgres');
const REDIS = readTable(DOC, '## Redis keys');
const KEPT_BY_HAND = readTable(DOC, '## Kept by hand');
const OUTCOMES = readTable(DOC, '## Outcomes');
const TABLES = [POSTGRES, REDIS, KEPT_BY_HAND];

function cellOf(table: Table, row: Row, column: string): string {
  return row.cells[table.header.indexOf(column)] ?? '';
}

/** Every outcome cell of a table, with the store and column it sits under. */
function outcomeCells(table: Table): { store: string; column: string; cell: string }[] {
  return table.rows.flatMap(row =>
    table.header
      .filter(column => !NON_OUTCOME_COLUMNS.includes(column))
      .map(column => ({ store: row.store, column, cell: cellOf(table, row, column) }))
  );
}

/**
 * Every file under each service's and package's src, minus node_modules and dist,
 * keyed by basename. A bare name in a Code column must resolve to exactly one file.
 */
function codeFilesByName(): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const area of ['services', 'packages']) {
    const areaDir = resolve(REPO_ROOT, area);
    for (const pkg of readdirSync(areaDir, { withFileTypes: true })) {
      const src = join(areaDir, pkg.name, 'src');
      if (!pkg.isDirectory() || !existsSync(src)) {
        continue;
      }
      for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
        const skipped = entry.parentPath
          .split(sep)
          .some(segment => segment === 'node_modules' || segment === 'dist');
        if (entry.isFile() && !skipped) {
          byName.set(entry.name, [...(byName.get(entry.name) ?? []), entry.parentPath]);
        }
      }
    }
  }
  return byName;
}

describe('turn store list: rows match the content stores in the tables', () => {
  it('the Postgres store names are the STORED models that keep content', () => {
    const contentModels = Object.entries(STORED)
      .filter(([, rule]) => rule.keeps === 'content')
      .map(([name]) => name);
    expect(POSTGRES.rows.map(row => row.store).sort()).toEqual(contentModels.sort());
  });

  it('the Redis store names are the CACHED prefixes that keep content', () => {
    const contentPrefixes = Object.entries(CACHED)
      .filter(([, rule]) => rule.keeps === 'content')
      .map(([name]) => name);
    expect(REDIS.rows.map(row => row.store).sort()).toEqual(contentPrefixes.sort());
  });

  it('Kept by hand has at least one row, so a parser that matches nothing fails here', () => {
    expect(KEPT_BY_HAND.rows.length).toBeGreaterThan(0);
  });

  it('store names are unique within each table', () => {
    const problems = TABLES.flatMap(table =>
      table.rows
        .filter((row, index) => table.rows.findIndex(other => other.store === row.store) !== index)
        .map(row => `${table.name} / ${row.store}: store listed more than once`)
    );
    expect(problems).toEqual([]);
  });
});

describe('turn store list: columns and outcome words', () => {
  it('each table has the documented columns', () => {
    expect(POSTGRES.header).toEqual([
      'Store',
      'Holds',
      'Delete',
      'Purge',
      'Edit',
      'Discord edit',
      'Reroll',
      'Code',
    ]);
    expect(REDIS.header).toEqual(['Store', 'Holds', 'Every path', 'Code']);
    expect(KEPT_BY_HAND.header).toEqual(['Store', 'Holds', 'Every path', 'Code']);
  });

  it('every row has one cell per column', () => {
    const problems = TABLES.flatMap(table =>
      table.rows
        .filter(row => row.cells.length !== table.header.length)
        .map(
          row =>
            `${table.name} / ${row.store}: ${row.cells.length} cells, the header has ${table.header.length}`
        )
    );
    expect(problems).toEqual([]);
  });

  it('the Outcomes table defines exactly the six outcome words', () => {
    const words = OUTCOMES.rows.map(row => stripTicks(row.cells[0] ?? ''));
    expect([...words].sort()).toEqual([...OUTCOME_WORDS].sort());
  });

  it('every outcome cell starts with a backticked word from the Outcomes table', () => {
    const allowed = OUTCOMES.rows.map(row => stripTicks(row.cells[0] ?? ''));
    const problems = TABLES.flatMap(table =>
      outcomeCells(table).flatMap(({ store, column, cell }) => {
        const word = leadingWord(cell);
        return word !== undefined && allowed.includes(word)
          ? []
          : [`${table.name} / ${store} / ${column}: "${cell}" does not start with an outcome word`];
      })
    );
    expect(problems).toEqual([]);
  });

  it('every partial or gap outcome says more than the word', () => {
    const problems = TABLES.flatMap(table =>
      outcomeCells(table).flatMap(({ store, column, cell }) => {
        const word = leadingWord(cell);
        if (word !== 'partial' && word !== 'gap') {
          return [];
        }
        const detail = cell
          .slice(word.length + 2)
          .replace(/^:/, '')
          .trim();
        return detail === ''
          ? [`${table.name} / ${store} / ${column}: "${cell}" gives no detail after "${word}"`]
          : [];
      })
    );
    expect(problems).toEqual([]);
  });
});

describe('turn store list: Code files exist', () => {
  it('every backticked file in a Code column exists', () => {
    const byName = codeFilesByName();
    const problems = TABLES.flatMap(table =>
      table.rows.flatMap(row =>
        backticked(cellOf(table, row, 'Code')).flatMap(name => {
          if (name.includes('/')) {
            return existsSync(resolve(REPO_ROOT, name))
              ? []
              : [`${table.name} / ${row.store} / Code: \`${name}\` does not exist`];
          }
          const matches = byName.get(name) ?? [];
          if (matches.length === 0) {
            return [`${table.name} / ${row.store} / Code: \`${name}\` does not exist`];
          }
          // A bare name that several files share proves nothing about which one the row means.
          return matches.length > 1
            ? [
                `${table.name} / ${row.store} / Code: \`${name}\` is ambiguous (${matches.length} files); give its path`,
              ]
            : [];
        })
      )
    );
    expect(problems).toEqual([]);
  });
});
