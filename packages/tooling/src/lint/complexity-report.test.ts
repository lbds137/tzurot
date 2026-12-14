import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolve } from 'node:path';

import {
  parseValueFromMessage,
  categorizeFindings,
  formatFinding,
  extractFindings,
  buildJSONOutput,
  runComplexityReport,
  type Finding,
} from './complexity-report.js';

// Module mocks local to this file: the real-tool canary (audits/canary.test.ts) runs in its own module graph.
const lintMocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  emitSummary: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFileSync: lintMocks.execFileSync,
}));
vi.mock('../audits/summary.js', () => ({
  emitSummary: lintMocks.emitSummary,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    file: '/home/user/project/services/bot-client/src/SomeService.ts',
    rule: 'max-lines',
    message: 'File has too many lines (350). Maximum allowed is 400.',
    line: 1,
    currentValue: 350,
    threshold: 320,
    limit: 400,
    percentOfLimit: 87.5,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// parseValueFromMessage
// ---------------------------------------------------------------------------

describe('parseValueFromMessage', () => {
  it('extracts value from parenthesized format (max-lines)', () => {
    expect(parseValueFromMessage('File has too many lines (450). Maximum allowed is 400.')).toBe(
      450
    );
  });

  it('extracts value from parenthesized format (max-statements)', () => {
    expect(
      parseValueFromMessage('Function has too many statements (42). Maximum allowed is 40.')
    ).toBe(42);
  });

  it('extracts value from "of N" format (complexity)', () => {
    expect(parseValueFromMessage('Function has a complexity of 17.')).toBe(17);
  });

  it('extracts value from max-lines-per-function message', () => {
    expect(parseValueFromMessage('Function has too many lines (95). Maximum allowed is 80.')).toBe(
      95
    );
  });

  it('extracts value from max-depth message', () => {
    expect(parseValueFromMessage('Blocks are nested too deeply (5). Maximum allowed is 3.')).toBe(
      5
    );
  });

  it('returns 0 when no numeric value matches', () => {
    expect(parseValueFromMessage('Some unrelated message without numbers')).toBe(0);
  });

  it('returns 0 for empty string', () => {
    expect(parseValueFromMessage('')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// categorizeFindings
// ---------------------------------------------------------------------------

describe('categorizeFindings', () => {
  it('groups findings by rule', () => {
    const findings: Finding[] = [
      makeFinding({ rule: 'max-lines', percentOfLimit: 90 }),
      makeFinding({ rule: 'complexity', percentOfLimit: 85 }),
      makeFinding({ rule: 'max-lines', percentOfLimit: 95 }),
      makeFinding({ rule: 'complexity', percentOfLimit: 110 }),
    ];

    const byRule = categorizeFindings(findings);

    expect(byRule.size).toBe(2);
    expect(byRule.get('max-lines')).toHaveLength(2);
    expect(byRule.get('complexity')).toHaveLength(2);
  });

  it('sorts each group by percentOfLimit descending', () => {
    const findings: Finding[] = [
      makeFinding({ rule: 'max-lines', percentOfLimit: 80 }),
      makeFinding({ rule: 'max-lines', percentOfLimit: 120 }),
      makeFinding({ rule: 'max-lines', percentOfLimit: 95 }),
    ];

    const byRule = categorizeFindings(findings);
    const maxLines = byRule.get('max-lines')!;

    expect(maxLines[0].percentOfLimit).toBe(120);
    expect(maxLines[1].percentOfLimit).toBe(95);
    expect(maxLines[2].percentOfLimit).toBe(80);
  });

  it('returns empty map for empty input', () => {
    const byRule = categorizeFindings([]);
    expect(byRule.size).toBe(0);
  });

  it('handles single finding', () => {
    const findings: Finding[] = [makeFinding({ rule: 'max-depth', percentOfLimit: 75 })];

    const byRule = categorizeFindings(findings);

    expect(byRule.size).toBe(1);
    expect(byRule.get('max-depth')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// formatFinding
// ---------------------------------------------------------------------------

describe('formatFinding', () => {
  const rootDir = '/home/user/project';

  it('contains relative path and line number', () => {
    const finding = makeFinding({
      file: '/home/user/project/services/bot-client/src/Foo.ts',
      line: 42,
    });

    const output = formatFinding(finding, rootDir);

    expect(output).toContain('services/bot-client/src/Foo.ts:42');
  });

  it('contains progress bar characters', () => {
    const finding = makeFinding({ percentOfLimit: 70 });

    const output = formatFinding(finding, rootDir);

    expect(output).toContain('█');
    expect(output).toContain('░');
  });

  it('contains percentage and current/limit values', () => {
    const finding = makeFinding({
      currentValue: 350,
      limit: 400,
      percentOfLimit: 87.5,
    });

    const output = formatFinding(finding, rootDir);

    expect(output).toContain('88%');
    expect(output).toContain('350/400');
  });

  it('clamps progress bar at 10 filled blocks for values over 100%', () => {
    const finding = makeFinding({ percentOfLimit: 150 });

    const output = formatFinding(finding, rootDir);

    // 10 filled blocks, 0 empty blocks
    expect(output).toContain('██████████');
    expect(output).not.toContain('░');
  });

  it('shows mostly empty bar for low percentages', () => {
    const finding = makeFinding({ percentOfLimit: 10 });

    const output = formatFinding(finding, rootDir);

    // 1 filled block, 9 empty blocks
    expect(output).toContain('█░░░░░░░░░');
  });
});

// ---------------------------------------------------------------------------
// extractFindings
// ---------------------------------------------------------------------------

describe('extractFindings', () => {
  it('extracts findings from ESLint results with matching rules', () => {
    const results = [
      {
        filePath: '/project/services/bot-client/src/Big.ts',
        messages: [
          {
            ruleId: 'max-lines',
            severity: 1,
            message: 'File has too many lines (450). Maximum allowed is 400.',
            line: 1,
            column: 1,
          },
        ],
        errorCount: 0,
        warningCount: 1,
      },
    ];

    const findings = extractFindings(results);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: '/project/services/bot-client/src/Big.ts',
      rule: 'max-lines',
      currentValue: 450,
      threshold: 320,
      limit: 400,
    });
  });

  it('ignores messages with non-matching ruleIds', () => {
    const results = [
      {
        filePath: '/project/src/foo.ts',
        messages: [
          {
            ruleId: 'no-unused-vars',
            severity: 1,
            message: "'x' is defined but never used.",
            line: 5,
            column: 7,
          },
          {
            ruleId: 'semi',
            severity: 2,
            message: 'Missing semicolon.',
            line: 10,
            column: 20,
          },
        ],
        errorCount: 1,
        warningCount: 1,
      },
    ];

    const findings = extractFindings(results);

    expect(findings).toHaveLength(0);
  });

  it('returns empty array for empty results', () => {
    expect(extractFindings([])).toEqual([]);
  });

  it('returns empty array when results have no messages', () => {
    const results = [
      {
        filePath: '/project/src/clean.ts',
        messages: [],
        errorCount: 0,
        warningCount: 0,
      },
    ];

    expect(extractFindings(results)).toEqual([]);
  });

  it('calculates percentOfLimit correctly', () => {
    const results = [
      {
        filePath: '/project/src/complex.ts',
        messages: [
          {
            ruleId: 'complexity',
            severity: 1,
            message: 'Function has a complexity of 17.',
            line: 10,
            column: 1,
          },
        ],
        errorCount: 0,
        warningCount: 1,
      },
    ];

    const findings = extractFindings(results);

    // complexity limit is 20, so 17/20 = 85%
    expect(findings[0].percentOfLimit).toBe(85);
    expect(findings[0].currentValue).toBe(17);
    expect(findings[0].limit).toBe(20);
    expect(findings[0].threshold).toBe(16);
  });

  it('extracts multiple findings from multiple files', () => {
    const results = [
      {
        filePath: '/project/src/a.ts',
        messages: [
          {
            ruleId: 'max-lines',
            severity: 1,
            message: 'File has too many lines (420). Maximum allowed is 400.',
            line: 1,
            column: 1,
          },
        ],
        errorCount: 0,
        warningCount: 1,
      },
      {
        filePath: '/project/src/b.ts',
        messages: [
          {
            ruleId: 'max-statements',
            severity: 1,
            message: 'Function has too many statements (45). Maximum allowed is 40.',
            line: 15,
            column: 1,
          },
          {
            ruleId: 'max-depth',
            severity: 1,
            message: 'Blocks are nested too deeply (4). Maximum allowed is 3.',
            line: 30,
            column: 5,
          },
        ],
        errorCount: 0,
        warningCount: 2,
      },
    ];

    const findings = extractFindings(results);

    expect(findings).toHaveLength(3);
    expect(findings.map(f => f.rule)).toEqual(['max-lines', 'max-statements', 'max-depth']);
  });

  it('mixes matching and non-matching rules correctly', () => {
    const results = [
      {
        filePath: '/project/src/mixed.ts',
        messages: [
          {
            ruleId: 'no-console',
            severity: 1,
            message: 'Unexpected console statement.',
            line: 1,
            column: 1,
          },
          {
            ruleId: 'complexity',
            severity: 1,
            message: 'Function has a complexity of 18.',
            line: 5,
            column: 1,
          },
          {
            ruleId: 'eqeqeq',
            severity: 2,
            message: "Expected '===' and instead saw '=='.",
            line: 12,
            column: 3,
          },
        ],
        errorCount: 1,
        warningCount: 2,
      },
    ];

    const findings = extractFindings(results);

    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe('complexity');
    expect(findings[0].currentValue).toBe(18);
  });
});

// ---------------------------------------------------------------------------
// buildJSONOutput
// ---------------------------------------------------------------------------

describe('buildJSONOutput', () => {
  it('has correct thresholds structure', () => {
    const findings: Finding[] = [];
    const byRule = new Map<
      'max-lines' | 'max-lines-per-function' | 'complexity' | 'max-statements' | 'max-depth',
      Finding[]
    >();

    const output = buildJSONOutput(findings, byRule);

    expect(output.thresholds.thresholdPercent).toBe(80);
    expect(output.thresholds.rules['max-lines']).toEqual({ threshold: 320, limit: 400 });
    expect(output.thresholds.rules['max-lines-per-function']).toEqual({
      threshold: 80,
      limit: 100,
    });
    expect(output.thresholds.rules.complexity).toEqual({ threshold: 16, limit: 20 });
    expect(output.thresholds.rules['max-statements']).toEqual({ threshold: 40, limit: 50 });
    expect(output.thresholds.rules['max-depth']).toEqual({ threshold: 3, limit: 4 });
  });

  it('counts atOrOverLimit and approaching correctly', () => {
    const findings: Finding[] = [
      makeFinding({ rule: 'max-lines', percentOfLimit: 110 }),
      makeFinding({ rule: 'max-lines', percentOfLimit: 100 }),
      makeFinding({ rule: 'max-lines', percentOfLimit: 90 }),
      makeFinding({ rule: 'max-lines', percentOfLimit: 75 }),
    ];

    const byRule = categorizeFindings(findings);
    const output = buildJSONOutput(findings, byRule);

    // 110% and 100% are at/over limit
    expect(output.summary.byRule['max-lines'].atOrOverLimit).toBe(2);
    // 90% is approaching (>= 80 and < 100)
    expect(output.summary.byRule['max-lines'].approaching).toBe(1);
    // 75% is neither
    expect(output.summary.byRule['max-lines'].count).toBe(4);
  });

  it('sets hasFailures true when percentOfLimit >= 100', () => {
    const findings: Finding[] = [makeFinding({ percentOfLimit: 100 })];

    const byRule = categorizeFindings(findings);
    const output = buildJSONOutput(findings, byRule);

    expect(output.summary.hasFailures).toBe(true);
  });

  it('sets hasFailures false when all under 100%', () => {
    const findings: Finding[] = [
      makeFinding({ percentOfLimit: 90 }),
      makeFinding({ percentOfLimit: 80 }),
    ];

    const byRule = categorizeFindings(findings);
    const output = buildJSONOutput(findings, byRule);

    expect(output.summary.hasFailures).toBe(false);
  });

  it('reports totalFindings correctly', () => {
    const findings: Finding[] = [
      makeFinding({ rule: 'max-lines', percentOfLimit: 85 }),
      makeFinding({ rule: 'complexity', percentOfLimit: 95 }),
      makeFinding({ rule: 'max-depth', percentOfLimit: 80 }),
    ];

    const byRule = categorizeFindings(findings);
    const output = buildJSONOutput(findings, byRule);

    expect(output.summary.totalFindings).toBe(3);
  });

  it('includes all findings in the output', () => {
    const findings: Finding[] = [
      makeFinding({ rule: 'max-lines', currentValue: 450 }),
      makeFinding({ rule: 'complexity', currentValue: 18 }),
    ];

    const byRule = categorizeFindings(findings);
    const output = buildJSONOutput(findings, byRule);

    expect(output.findings).toEqual(findings);
  });

  it('handles empty findings', () => {
    const output = buildJSONOutput([], new Map());

    expect(output.summary.totalFindings).toBe(0);
    expect(output.summary.hasFailures).toBe(false);
    expect(output.summary.byRule).toEqual({});
    expect(output.findings).toEqual([]);
  });
});

describe('runComplexityReport (mutually-exclusive flags)', () => {
  it('throws when both --json and --summary are passed', async () => {
    // The two flags emit machine-readable output in incompatible shapes;
    // silently dropping one would surprise scripts that pass both.
    await expect(runComplexityReport({ json: true, summary: true })).rejects.toThrow(
      '--json and --summary are mutually exclusive'
    );
  });
});

// ---------------------------------------------------------------------------
// runComplexityReport (ESLint boundary mocked; orchestration runs for real)
// ---------------------------------------------------------------------------

const ROOT = '/fixture-root';

function lintMessage(ruleId: string, message: string, line = 1) {
  return { ruleId, severity: 1, message, line, column: 1 };
}

function lintFile(file: string, messages: ReturnType<typeof lintMessage>[]) {
  return { filePath: `${ROOT}/${file}`, messages, errorCount: 0, warningCount: messages.length };
}

/** 125% of the complexity limit: at/over. */
const AT_LIMIT = lintFile('services/big.ts', [
  lintMessage('complexity', 'Function has a complexity of 25.'),
]);
/** 85% of the complexity limit: approaching. */
const APPROACHING = lintFile('services/mid.ts', [
  lintMessage('complexity', 'Function has a complexity of 17.'),
]);

function eslintReturns(results: unknown[]): void {
  lintMocks.execFileSync.mockReturnValue(JSON.stringify(results));
}

function textOf(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
}

describe('runComplexityReport', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    lintMocks.execFileSync.mockReset();
    lintMocks.emitSummary.mockReset();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Throwing stub: execution stops where production stops.
    vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
      throw new Error(`process.exit:${code}`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('eslint invocation', () => {
    it('runs eslint with the rule overrides and default targets in rootDir', async () => {
      eslintReturns([]);

      await runComplexityReport({ rootDir: ROOT });

      const [cmd, args, opts] = lintMocks.execFileSync.mock.calls[0];
      expect(cmd).toBe('npx');
      expect(args.slice(0, 2)).toEqual(['eslint', '--format=json']);
      expect(args.filter((a: string) => a.startsWith('--rule='))).toHaveLength(5);
      expect(args.slice(-2)).toEqual(['services/', 'packages/']);
      expect(opts).toMatchObject({ cwd: resolve(ROOT) });
    });

    it('honours a targetDirs override', async () => {
      eslintReturns([]);

      await runComplexityReport({ rootDir: ROOT, targetDirs: ['src/'] });

      const [, args] = lintMocks.execFileSync.mock.calls[0];
      expect(args.slice(-1)).toEqual(['src/']);
    });

    it('passes --config when configPath is given', async () => {
      eslintReturns([]);

      await runComplexityReport({ rootDir: ROOT, configPath: '/cfg/eslint.config.mjs' });

      const [, args] = lintMocks.execFileSync.mock.calls[0];
      expect(args[args.indexOf('--config') + 1]).toBe('/cfg/eslint.config.mjs');
    });

    it('omits --config when configPath is absent', async () => {
      eslintReturns([]);

      await runComplexityReport({ rootDir: ROOT });

      const [, args] = lintMocks.execFileSync.mock.calls[0];
      expect(args).not.toContain('--config');
    });
  });

  describe('non-zero eslint exit', () => {
    it('still processes the JSON carried on a thrown error', async () => {
      lintMocks.execFileSync.mockImplementation(() => {
        throw Object.assign(new Error('eslint exited 1'), {
          stdout: JSON.stringify([AT_LIMIT]),
        });
      });

      await runComplexityReport({ rootDir: ROOT, noFail: true });

      expect(textOf(logSpy)).toContain('Cyclomatic Complexity (1 items)');
    });

    it('propagates an error that carries no stdout', async () => {
      lintMocks.execFileSync.mockImplementation(() => {
        throw new Error('spawn npx ENOENT');
      });

      await expect(runComplexityReport({ rootDir: ROOT })).rejects.toThrow('spawn npx ENOENT');
    });

    it('rejects with the parse error and the start of the output when it is not JSON', async () => {
      lintMocks.execFileSync.mockReturnValue('not json at all');

      await expect(runComplexityReport({ rootDir: ROOT })).rejects.toThrow(
        'Failed to parse ESLint JSON output'
      );
      await expect(runComplexityReport({ rootDir: ROOT })).rejects.toThrow('not json at all');
    });
  });

  describe('default human mode', () => {
    it('prints the thresholds header', async () => {
      eslintReturns([]);

      await runComplexityReport({ rootDir: ROOT });

      expect(textOf(logSpy)).toContain('Thresholds (80% of ESLint limits)');
    });

    it('reports no findings and ignores non-complexity rules', async () => {
      eslintReturns([
        lintFile('services/x.ts', [
          lintMessage('no-unused-vars', "'x' is defined but never used."),
        ]),
      ]);

      await runComplexityReport({ rootDir: ROOT });

      expect(textOf(logSpy)).toContain('No files or functions approaching complexity limits!');
    });

    it('prints the per-rule header with the item count', async () => {
      eslintReturns([AT_LIMIT, APPROACHING]);

      await runComplexityReport({ rootDir: ROOT, noFail: true });

      expect(textOf(logSpy)).toContain('Cyclomatic Complexity (2 items)');
    });

    it('shows five rows and an overflow line for six findings unless verbose', async () => {
      const six = Array.from({ length: 6 }, (_, i) =>
        lintFile(`services/f${i}.ts`, [
          lintMessage('complexity', 'Function has a complexity of 17.', i + 1),
        ])
      );
      eslintReturns(six);

      await runComplexityReport({ rootDir: ROOT });

      const rows = logSpy.mock.calls.filter((call: unknown[]) =>
        String(call[0]).includes('(17/20)')
      );
      expect(rows).toHaveLength(5);
      expect(textOf(logSpy)).toContain('... and 1 more');
    });

    it('shows every row and no overflow line when verbose', async () => {
      const six = Array.from({ length: 6 }, (_, i) =>
        lintFile(`services/f${i}.ts`, [
          lintMessage('complexity', 'Function has a complexity of 17.', i + 1),
        ])
      );
      eslintReturns(six);

      await runComplexityReport({ rootDir: ROOT, verbose: true });

      const rows = logSpy.mock.calls.filter((call: unknown[]) =>
        String(call[0]).includes('(17/20)')
      );
      expect(rows).toHaveLength(6);
      expect(textOf(logSpy)).not.toContain('and 1 more');
    });

    it('prints the at/over and approaching counts in the summary', async () => {
      eslintReturns([AT_LIMIT, APPROACHING]);

      await runComplexityReport({ rootDir: ROOT, noFail: true });

      expect(textOf(logSpy)).toContain('Cyclomatic Complexity: 1 at/over limit, 1 approaching');
    });

    it('exits 1 when an item is at or over the limit', async () => {
      eslintReturns([AT_LIMIT]);

      await expect(runComplexityReport({ rootDir: ROOT })).rejects.toThrow('process.exit:1');

      expect(textOf(logSpy)).toContain('items are at or over ESLint limits');
    });

    it('does not exit for an at/over item when noFail is set', async () => {
      eslintReturns([AT_LIMIT]);

      await expect(runComplexityReport({ rootDir: ROOT, noFail: true })).resolves.toBeUndefined();

      expect(textOf(logSpy)).toContain('items are at or over ESLint limits');
    });

    it('suggests refactoring and does not exit when only approaching items exist', async () => {
      eslintReturns([APPROACHING]);

      await expect(runComplexityReport({ rootDir: ROOT })).resolves.toBeUndefined();

      expect(textOf(logSpy)).toContain('Consider refactoring');
    });
  });

  describe('json mode', () => {
    it('omits the thresholds header and prints buildJSONOutput', async () => {
      const results = [AT_LIMIT, APPROACHING];
      eslintReturns(results);

      await runComplexityReport({ rootDir: ROOT, json: true, noFail: true });

      const printed = JSON.parse(String(logSpy.mock.calls[0][0]));
      const findings = extractFindings(results as never);
      expect(printed).toEqual(buildJSONOutput(findings, categorizeFindings(findings)));
      expect(printed.summary.totalFindings).toBe(2);
      expect(printed.summary.byRule.complexity).toEqual({
        count: 2,
        atOrOverLimit: 1,
        approaching: 1,
      });
      expect(printed.summary.hasFailures).toBe(true);
      expect(textOf(logSpy)).not.toContain('Thresholds');
    });

    it('exits 1 on failures unless noFail is set', async () => {
      eslintReturns([AT_LIMIT]);

      await expect(runComplexityReport({ rootDir: ROOT, json: true })).rejects.toThrow(
        'process.exit:1'
      );
      await expect(
        runComplexityReport({ rootDir: ROOT, json: true, noFail: true })
      ).resolves.toBeUndefined();
    });
  });

  describe('summary mode', () => {
    it('omits the thresholds header and emits the audit summary', async () => {
      eslintReturns([APPROACHING]);

      await runComplexityReport({ rootDir: ROOT, summary: true });

      expect(textOf(logSpy)).not.toContain('Thresholds');
      expect(logSpy).not.toHaveBeenCalled();
      expect(lintMocks.emitSummary).toHaveBeenCalledWith({
        tool: 'lint:complexity-report',
        status: 'warn',
        findings: 1,
        baseline: 0,
      });
    });

    it.each([
      ['ok', [], 0],
      ['warn', [APPROACHING], 1],
      ['fail', [AT_LIMIT], 1],
    ])('emits status %s', async (status, results, findings) => {
      eslintReturns(results as unknown[]);

      await runComplexityReport({ rootDir: ROOT, summary: true, noFail: true });

      expect(lintMocks.emitSummary).toHaveBeenCalledWith({
        tool: 'lint:complexity-report',
        status,
        findings,
        baseline: 0,
      });
    });

    it('exits 1 on a fail status unless noFail is set, after emitting', async () => {
      eslintReturns([AT_LIMIT]);

      await expect(runComplexityReport({ rootDir: ROOT, summary: true })).rejects.toThrow(
        'process.exit:1'
      );
      expect(lintMocks.emitSummary).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'fail' })
      );
    });
  });
});
