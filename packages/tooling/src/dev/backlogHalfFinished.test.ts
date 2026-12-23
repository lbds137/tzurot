import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QUEUE_REL_PATH,
  checkHalfFinished,
  checkHalfFinishedContent,
  loadHalfFinishedRows,
  parseHalfFinishedBin,
  parseHalfFinishedSection,
  renderHalfFinishedLine,
  type HalfFinishedRow,
} from './backlogHalfFinished.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');

const SAMPLE_QUEUE = [
  '## Theme Queue',
  '',
  '### Half-finished — epics with shipped work and no slot',
  '',
  '_Intro prose explaining the section — not a table row._',
  '',
  '| Epic | Remainder | Bin | Trigger / disposition |',
  '| --- | --- | --- | --- |',
  '| `doc-27` v2 Parity | parity BUILDS | gated | `doc-14` finishes |',
  '| `doc-86` Character messages | Phase 0 decisions | owner | owner call |',
  '| `doc-24` Typing indicator | log investigation | pivoted → drain | TASK-1087 |',
  '',
  '### Phase A — Rock Solid',
  '',
  '| Not | A | Half-finished | Row |',
  '| --- | --- | --- | --- |',
  '| ignored | row | invalid-bin | outside section |',
].join('\n');

describe('parseHalfFinishedBin', () => {
  it('accepts exact base bins (gated, owner, pivoted) with surrounding whitespace', () => {
    expect(parseHalfFinishedBin('gated')).toBe('gated');
    expect(parseHalfFinishedBin('owner')).toBe('owner');
    expect(parseHalfFinishedBin('pivoted')).toBe('pivoted');
    expect(parseHalfFinishedBin('  gated  ')).toBe('gated');
  });

  it('accepts pivoted with arrow disposition (unicode and ASCII arrows)', () => {
    expect(parseHalfFinishedBin('pivoted → drain')).toBe('pivoted');
    expect(parseHalfFinishedBin('pivoted -> drain')).toBe('pivoted');
    expect(parseHalfFinishedBin('pivoted→drain')).toBe('pivoted');
  });

  it('rejects unknown, capitalized, trailing-text, or incomplete bin values', () => {
    for (const invalid of [
      'parked',
      'deferred',
      'Gated',
      'OWNER',
      'gated → drain',
      'owner -> drain',
      'pivoted → ',
      'pivoted ->',
      'gated extra',
      '',
      '   ',
    ]) {
      expect(parseHalfFinishedBin(invalid), `expected '${invalid}' to be rejected`).toBeNull();
    }
  });
});

describe('parseHalfFinishedSection', () => {
  it('extracts rows under ### Half-finished, ignores intro prose, and stops at the next heading', () => {
    const result = parseHalfFinishedSection(SAMPLE_QUEUE);
    expect(result.sectionFound).toBe(true);
    expect(result.tableFound).toBe(true);
    expect(result.malformedRows).toEqual([]);
    expect(result.rows).toEqual([
      {
        epic: '`doc-27` v2 Parity',
        remainder: 'parity BUILDS',
        bin: 'gated',
        baseBin: 'gated',
        trigger: '`doc-14` finishes',
      },
      {
        epic: '`doc-86` Character messages',
        remainder: 'Phase 0 decisions',
        bin: 'owner',
        baseBin: 'owner',
        trigger: 'owner call',
      },
      {
        epic: '`doc-24` Typing indicator',
        remainder: 'log investigation',
        bin: 'pivoted → drain',
        baseBin: 'pivoted',
        trigger: 'TASK-1087',
      },
    ]);
  });

  it('stops at a ## heading as well as a ### heading', () => {
    const md = [
      '### Half-finished',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '| Alpha | Phase 2 | gated | gate |',
      '## Next Top-Level Section',
      '| Beta | Phase 3 | unknown | ignored |',
    ].join('\n');
    const result = parseHalfFinishedSection(md);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].epic).toBe('Alpha');
  });

  it('handles a valid header + separator table with zero data rows', () => {
    const md = [
      '### Half-finished',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| :--- | :---: | ---: | --- |',
    ].join('\n');
    const result = parseHalfFinishedSection(md);
    expect(result).toEqual({
      sectionFound: true,
      tableFound: true,
      headerValid: true,
      headerCells: ['Epic', 'Remainder', 'Bin', 'Trigger / disposition'],
      rows: [],
      malformedRows: [],
    });
  });

  it('reports sectionFound=false when the heading is absent', () => {
    const result = parseHalfFinishedSection('## Theme Queue\n\n### Phase A\n- item\n');
    expect(result).toEqual({
      sectionFound: false,
      tableFound: false,
      headerValid: false,
      headerCells: [],
      rows: [],
      malformedRows: [],
    });
  });

  it('reports tableFound=false when the section has no table or an invalid separator', () => {
    const noTable = parseHalfFinishedSection('### Half-finished\n\nJust prose.\n');
    expect(noTable).toEqual({
      sectionFound: true,
      tableFound: false,
      headerValid: false,
      headerCells: [],
      rows: [],
      malformedRows: [],
    });

    const badSeparator = parseHalfFinishedSection(
      [
        '### Half-finished',
        '| Epic | Remainder | Bin | Trigger / disposition |',
        '| not | a | separator | row |',
      ].join('\n')
    );
    expect(badSeparator).toEqual({
      sectionFound: true,
      tableFound: false,
      headerValid: false,
      headerCells: [],
      rows: [],
      malformedRows: [],
    });
  });

  it('preserves escaped pipes outside backticks and raw pipes/backslashes inside backtick spans', () => {
    const md = [
      '### Half-finished',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '| `doc-1` A \\| B | `a|b` and ``c `|` d`` and `x\\|y` | gated | wait for `foo|bar` |',
    ].join('\n');
    const result = parseHalfFinishedSection(md);
    expect(result.headerValid).toBe(true);
    expect(result.malformedRows).toEqual([]);
    expect(result.rows).toEqual([
      {
        epic: '`doc-1` A | B',
        remainder: '`a|b` and ``c `|` d`` and `x\\|y`',
        bin: 'gated',
        baseBin: 'gated',
        trigger: 'wait for `foo|bar`',
      },
    ]);
  });

  it('rejects swapped or renamed header columns without parsing rows', () => {
    const swapped = parseHalfFinishedSection(
      [
        '### Half-finished',
        '| Remainder | Epic | Bin | Trigger / disposition |',
        '| --- | --- | --- | --- |',
        '| Phase 2 | Alpha | bad-bin | gate |',
      ].join('\n')
    );
    expect(swapped).toEqual({
      sectionFound: true,
      tableFound: true,
      headerValid: false,
      headerCells: ['Remainder', 'Epic', 'Bin', 'Trigger / disposition'],
      rows: [],
      malformedRows: [],
    });

    const renamed = parseHalfFinishedSection(
      [
        '### Half-finished',
        '| Epic | Remaining | Status | Notes |',
        '| --- | --- | --- | --- |',
        '| Alpha | Phase 2 | gated | gate |',
      ].join('\n')
    );
    expect(renamed).toEqual({
      sectionFound: true,
      tableFound: true,
      headerValid: false,
      headerCells: ['Epic', 'Remaining', 'Status', 'Notes'],
      rows: [],
      malformedRows: [],
    });
  });

  it('stops at the end of the first contiguous table block and ignores a second table in the same section', () => {
    const md = [
      '### Half-finished',
      '',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '| Alpha | Phase 2 | gated | gate |',
      '',
      'Notes below the table:',
      '',
      '| Legend | Meaning |',
      '| --- | --- |',
      '| gated | blocked |',
    ].join('\n');
    const result = parseHalfFinishedSection(md);
    expect(result.headerValid).toBe(true);
    expect(result.malformedRows).toEqual([]);
    expect(result.rows).toEqual([
      {
        epic: 'Alpha',
        remainder: 'Phase 2',
        bin: 'gated',
        baseBin: 'gated',
        trigger: 'gate',
      },
    ]);
  });

  it('collects rows whose column count is not 4 in malformedRows', () => {
    const md = [
      '### Half-finished',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '| Too | Few | Columns |',
      '| Valid | Slice | owner | call |',
      '| Too | Many | Columns | Here | Extra |',
    ].join('\n');
    const result = parseHalfFinishedSection(md);
    expect(result.tableFound).toBe(true);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].epic).toBe('Valid');
    expect(result.malformedRows).toEqual([
      '| Too | Few | Columns |',
      '| Too | Many | Columns | Here | Extra |',
    ]);
  });
});

describe('checkHalfFinishedContent', () => {
  it('passes a valid table including pivoted → drain rows', () => {
    expect(checkHalfFinishedContent(SAMPLE_QUEUE)).toEqual([]);
  });

  it('passes a valid table with zero data rows', () => {
    const md = [
      '### Half-finished',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
    ].join('\n');
    expect(checkHalfFinishedContent(md)).toEqual([]);
  });

  it('flags a missing ### Half-finished section', () => {
    expect(checkHalfFinishedContent('## Theme Queue\n')).toEqual([
      `${QUEUE_REL_PATH}: missing '### Half-finished' section`,
    ]);
  });

  it('flags a ### Half-finished section with no markdown table', () => {
    expect(checkHalfFinishedContent('### Half-finished\n\nNo table here.\n')).toEqual([
      `${QUEUE_REL_PATH}: '### Half-finished' section has no markdown table`,
    ]);
  });

  it('flags swapped or renamed header columns without emitting bogus row or bin errors', () => {
    const swapped = [
      '### Half-finished',
      '| Remainder | Epic | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '| Phase 2 |  | bogus-bin |',
    ].join('\n');
    expect(checkHalfFinishedContent(swapped)).toEqual([
      `${QUEUE_REL_PATH}: Half-finished table header must be 'Epic | Remainder | Bin | Trigger / disposition' ` +
        "(found 'Remainder | Epic | Bin | Trigger / disposition')",
    ]);

    const renamed = [
      '### Half-finished',
      '| Epic | Remaining | Status | Notes |',
      '| --- | --- | --- | --- |',
      '| Alpha | Phase 2 | unknown | gate |',
    ].join('\n');
    expect(checkHalfFinishedContent(renamed)).toEqual([
      `${QUEUE_REL_PATH}: Half-finished table header must be 'Epic | Remainder | Bin | Trigger / disposition' ` +
        "(found 'Epic | Remaining | Status | Notes')",
    ]);
  });

  it('flags an unknown bin naming both epic and bin', () => {
    const md = [
      '### Half-finished',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '| `doc-99` Mystery | Phase 2 | parked | someday |',
    ].join('\n');
    expect(checkHalfFinishedContent(md)).toEqual([
      `${QUEUE_REL_PATH}: Half-finished row '\`doc-99\` Mystery' has unknown bin 'parked' — ` +
        "must be one of gated | owner | pivoted (or 'pivoted → <disposition>')",
    ]);
  });

  it('flags malformed rows with wrong column counts', () => {
    const md = [
      '### Half-finished',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '| `doc-99` | Missing trigger | gated |',
    ].join('\n');
    expect(checkHalfFinishedContent(md)).toEqual([
      `${QUEUE_REL_PATH}: Half-finished row '| \`doc-99\` | Missing trigger | gated |' ` +
        'must have 4 columns (Epic | Remainder | Bin | Trigger / disposition)',
    ]);
  });

  it('flags an empty Epic cell and uses (empty) when bin is also unknown', () => {
    const md = [
      '### Half-finished',
      '| Epic | Remainder | Bin | Trigger / disposition |',
      '| --- | --- | --- | --- |',
      '|  | Phase 2 | mystery | trigger |',
    ].join('\n');
    expect(checkHalfFinishedContent(md)).toEqual([
      `${QUEUE_REL_PATH}: Half-finished row has empty Epic cell`,
      `${QUEUE_REL_PATH}: Half-finished row '(empty)' has unknown bin 'mystery' — ` +
        "must be one of gated | owner | pivoted (or 'pivoted → <disposition>')",
    ]);
  });
});

describe('checkHalfFinished / loadHalfFinishedRows (filesystem)', () => {
  const tempDirs: string[] = [];

  function makeRoot(queueContent?: string): string {
    const root = mkdtempSync(join(tmpdir(), 'half-finished-'));
    tempDirs.push(root);
    if (queueContent !== undefined) {
      const queuePath = join(root, QUEUE_REL_PATH);
      mkdirSync(dirname(queuePath), { recursive: true });
      writeFileSync(queuePath, queueContent, 'utf-8');
    }
    return root;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('returns [] for both checkHalfFinished and loadHalfFinishedRows when queue.md is absent', () => {
    const root = makeRoot();
    expect(checkHalfFinished(root)).toEqual([]);
    expect(loadHalfFinishedRows(root)).toEqual([]);
  });

  it('loads rows and passes lint when queue.md has a valid Half-finished table', () => {
    const root = makeRoot(SAMPLE_QUEUE);
    expect(checkHalfFinished(root)).toEqual([]);
    const rows = loadHalfFinishedRows(root);
    expect(rows).toHaveLength(3);
    expect(rows.map(r => r.baseBin)).toEqual(['gated', 'owner', 'pivoted']);
  });

  it('reports repo-relative path in checkHalfFinished problems', () => {
    const root = makeRoot('## Theme Queue\n');
    expect(checkHalfFinished(root)).toEqual([
      `${QUEUE_REL_PATH}: missing '### Half-finished' section`,
    ]);
  });

  it('parses the live repo planning/cold/queue.md cleanly with zero lint problems', () => {
    expect(checkHalfFinished(REPO_ROOT)).toEqual([]);
    const rows = loadHalfFinishedRows(REPO_ROOT);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row.baseBin !== null)).toBe(true);
  });
});

describe('renderHalfFinishedLine', () => {
  it('renders a normal row with epic, raw bin, remainder, and trigger', () => {
    const row: HalfFinishedRow = {
      epic: '`doc-24` Typing indicator',
      remainder: 'two sub-items + log investigation',
      bin: 'pivoted → drain',
      baseBin: 'pivoted',
      trigger: 'TASK-1087',
    };
    expect(renderHalfFinishedLine(row)).toBe(
      '- `doc-24` Typing indicator [pivoted → drain] — two sub-items + log investigation → TASK-1087'
    );
  });

  it('uses fallback placeholders when remainder or trigger is empty', () => {
    const row: HalfFinishedRow = {
      epic: '`doc-107` Consolidation',
      remainder: '',
      bin: 'gated',
      baseBin: 'gated',
      trigger: '',
    };
    expect(renderHalfFinishedLine(row)).toBe(
      '- `doc-107` Consolidation [gated] — (no remainder) → (no trigger)'
    );
  });
});
