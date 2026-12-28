import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  includesServices,
  includesContracts,
  printServiceSection,
  printContractSection,
  printRatchetSummary,
} from './audit-reporting.js';
import type { ServiceAuditResult, ContractAuditResult } from './audit-utils.js';

function makeServiceResult(overrides: Partial<ServiceAuditResult> = {}): ServiceAuditResult {
  return {
    allServices: ['a.ts', 'b.ts', 'c.ts'],
    servicesWithPrisma: ['a.ts', 'b.ts'],
    servicesWithoutPrisma: ['c.ts'],
    testedServices: ['a.ts'],
    untestedServices: ['b.ts'],
    coverage: 50,
    newGaps: [],
    fixedGaps: [],
    ...overrides,
  };
}

function makeContractResult(overrides: Partial<ContractAuditResult> = {}): ContractAuditResult {
  return {
    allSchemas: ['S1', 'S2'],
    testedSchemas: ['S1'],
    untestedSchemas: ['S2'],
    coverage: 50,
    newGaps: [],
    fixedGaps: [],
    ...overrides,
  };
}

describe('audit-reporting', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  function loggedText(): string {
    return logSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
  }

  describe('category helpers', () => {
    it('includesServices returns true for undefined or services only', () => {
      expect(includesServices(undefined)).toBe(true);
      expect(includesServices('services')).toBe(true);
      expect(includesServices('contracts')).toBe(false);
    });

    it('includesContracts returns true for undefined or contracts only', () => {
      expect(includesContracts(undefined)).toBe(true);
      expect(includesContracts('contracts')).toBe(true);
      expect(includesContracts('services')).toBe(false);
    });
  });

  describe('printServiceSection', () => {
    it('prints fixed and new gaps without verbose lists', () => {
      printServiceSection(
        makeServiceResult({
          fixedGaps: ['old.ts'],
          untestedServices: ['known.ts', 'fresh.ts'],
          newGaps: ['fresh.ts'],
        }),
        false
      );
      const out = loggedText();
      expect(out).toContain('Fixed gaps');
      expect(out).toContain('old.ts');
      expect(out).toContain('- known.ts');
      expect(out).toContain('❌ NEW fresh.ts');
      expect(out).not.toContain('Auto-exempt');
    });

    it('prints auto-exempt truncation and covered list in verbose mode', () => {
      const exempt = Array.from({ length: 12 }, (_, i) => `exempt-${i}.ts`);
      printServiceSection(makeServiceResult({ servicesWithoutPrisma: exempt }), true);
      const out = loggedText();
      expect(out).toContain('Auto-exempt');
      expect(out).toContain('... and 2 more');
      expect(out).toContain('Covered:');
    });
  });

  describe('printContractSection', () => {
    it('truncates known gaps at 10 when not verbose', () => {
      const gaps = Array.from({ length: 12 }, (_, i) => `Schema${i}`);
      printContractSection(
        makeContractResult({
          allSchemas: gaps,
          untestedSchemas: gaps,
          newGaps: ['Schema0'],
          fixedGaps: ['OldSchema'],
        }),
        false
      );
      const out = loggedText();
      expect(out).toContain('OldSchema');
      expect(out).toContain('❌ NEW Schema0');
      expect(out).toContain('- Schema9');
      expect(out).not.toContain('Schema10');
      expect(out).toContain('... and 2 more (use --verbose to see all)');
    });

    it('shows all known gaps and tested truncation in verbose mode', () => {
      const schemas = Array.from({ length: 12 }, (_, i) => `Schema${i}`);
      printContractSection(
        makeContractResult({
          allSchemas: schemas,
          testedSchemas: schemas,
          untestedSchemas: schemas,
        }),
        true
      );
      const out = loggedText();
      expect(out).toContain('Tested schemas:');
      expect(out).toContain('Schema11');
      expect(out).not.toContain('use --verbose');
    });
  });

  describe('printRatchetSummary', () => {
    it('reports overall pass when both categories pass', () => {
      printRatchetSummary({
        services: makeServiceResult(),
        contracts: makeContractResult(),
        servicesPass: true,
        contractsPass: true,
      });
      const out = loggedText();
      expect(out).toContain('Service tests:  ✅ PASS');
      expect(out).toContain('Contract tests: ✅ PASS');
      expect(out).toContain('Overall:        ✅ ALL AUDITS PASSED');
    });

    it('reports overall fail when selected category fails and hides excluded one', () => {
      printRatchetSummary(
        {
          services: makeServiceResult({ newGaps: ['x.ts'] }),
          contracts: makeContractResult(),
          servicesPass: false,
          contractsPass: true,
        },
        'services'
      );
      const out = loggedText();
      expect(out).toContain('Service tests:  ❌ FAIL (1 new gaps)');
      expect(out).not.toContain('Contract tests:');
      expect(out).toContain('Overall:        ❌ AUDIT FAILED');
    });
  });
});
