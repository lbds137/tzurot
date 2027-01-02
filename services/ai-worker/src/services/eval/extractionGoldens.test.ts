import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface ExtractionGoldenEntry {
  id: string;
  knownFacts: { statement: string }[];
  expectFacts: string[];
  allowedExtras?: string[];
  expectSupersedesKnownIndex: number[];
}

interface ExtractionGoldenFile {
  goldens: ExtractionGoldenEntry[];
}

const PROSE_ROLE_PATTERN = /\bthe\s+(?:user|assistant)\b/i;

function loadGoldenCorpus(): ExtractionGoldenFile {
  const path = fileURLToPath(new URL('./extraction-goldens.json', import.meta.url));
  return JSON.parse(readFileSync(path, 'utf-8')) as ExtractionGoldenFile;
}

describe('extraction-goldens.json', () => {
  const { goldens } = loadGoldenCorpus();

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('maintains structural integrity across golden entries', () => {
    expect(Array.isArray(goldens)).toBe(true);
    expect(goldens.length).toBeGreaterThan(0);

    const seenIds = new Set<string>();
    for (const golden of goldens) {
      expect(golden.id.trim().length).toBeGreaterThan(0);
      expect(seenIds.has(golden.id)).toBe(false);
      seenIds.add(golden.id);

      for (const index of golden.expectSupersedesKnownIndex) {
        expect(Number.isInteger(index)).toBe(true);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(index).toBeLessThan(golden.knownFacts.length);
      }
    }
  });

  it('matches prose role references and allows placeholder syntax', () => {
    const proseRoleCases = [
      'The user has a cat named Miso',
      "The user's birthday is March 14",
      '{assistant} calls the user Skip',
      'The user and the assistant have talked for months',
    ];
    const placeholderCases = [
      '{user} has a cat named Miso',
      "{user}'s birthday is March 14",
      '{assistant} calls {user} Skip',
      '{user} and {assistant} have talked for months',
    ];

    for (const value of proseRoleCases) {
      expect(PROSE_ROLE_PATTERN.test(value)).toBe(true);
    }
    for (const value of placeholderCases) {
      expect(PROSE_ROLE_PATTERN.test(value)).toBe(false);
    }
  });

  it('uses {user} and {assistant} placeholders in all durable-fact strings', () => {
    const offenders: string[] = [];

    for (const golden of goldens) {
      for (const [index, fact] of golden.knownFacts.entries()) {
        if (PROSE_ROLE_PATTERN.test(fact.statement)) {
          offenders.push(`${golden.id}.knownFacts[${index}].statement: ${fact.statement}`);
        }
      }
      for (const [index, fact] of golden.expectFacts.entries()) {
        if (PROSE_ROLE_PATTERN.test(fact)) {
          offenders.push(`${golden.id}.expectFacts[${index}]: ${fact}`);
        }
      }
      for (const [index, fact] of (golden.allowedExtras ?? []).entries()) {
        if (PROSE_ROLE_PATTERN.test(fact)) {
          offenders.push(`${golden.id}.allowedExtras[${index}]: ${fact}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
