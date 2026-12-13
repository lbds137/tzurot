import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from './no-raw-discord-timestamp.js';
import {
  DISCORD_TIMESTAMP_ALLOWLIST,
  discordTimestampBudgetTotal,
} from './discord-timestamp-allowlist.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('allowlist contract (shrink-only)', () => {
  it('never grows past the grandfathered ceiling', () => {
    // Shrinking (moving sites onto formatDiscordTimestamp) passes without
    // touching this pin; new hand-built timestamps fail it. Lower the ceiling
    // opportunistically when the total drops.
    expect(discordTimestampBudgetTotal()).toBeLessThanOrEqual(6);
  });

  it('contains no stale entries — every allowlisted file still exists', () => {
    const stale = Object.keys(DISCORD_TIMESTAMP_ALLOWLIST).filter(
      relPath => !existsSync(path.join(repoRoot, relPath))
    );
    expect(stale).toEqual([]);
  });

  it('lists only positive budgets', () => {
    for (const [file, budget] of Object.entries(DISCORD_TIMESTAMP_ALLOWLIST)) {
      expect(budget, `${file} has a zero/negative budget — remove the entry`).toBeGreaterThan(0);
    }
  });

  it('keys only bot-client source (the pre-push allowlist gate matches that prefix)', () => {
    const outside = Object.keys(DISCORD_TIMESTAMP_ALLOWLIST).filter(
      relPath => !relPath.startsWith('services/bot-client/src/')
    );
    expect(outside).toEqual([]);
  });
});

describe('budgets stay exact (live staleness sweep)', () => {
  // Lint every allowlisted file under an UNLISTED path (same bot-client src
  // marker, so scope applies, but budget 0 → every hand-built timestamp
  // reports) and require the actual count to EQUAL the recorded budget.
  // Under-budget means a site was migrated away without shrinking the entry —
  // leftover budget is headroom for a new raw timestamp. Over-budget files fail
  // `pnpm lint` itself; this sweep is the shrink side.
  const linter = new Linter({ configType: 'flat' });
  const config = [
    {
      files: ['**/*.ts'],
      languageOptions: {
        parser: tseslint.parser as unknown as Linter.Parser,
        ecmaVersion: 2022 as const,
        sourceType: 'module' as const,
      },
      plugins: { test: { rules: { 'no-raw-discord-timestamp': rule } } },
      rules: { 'test/no-raw-discord-timestamp': 'error' as const },
    },
  ];

  it(
    'every allowlisted budget equals the file’s actual hand-built timestamp count',
    { timeout: 30_000 },
    () => {
      const mismatches: string[] = [];
      for (const [relPath, budget] of Object.entries(DISCORD_TIMESTAMP_ALLOWLIST)) {
        const full = path.join(repoRoot, relPath);
        if (!existsSync(full)) {
          continue; // the existence test reports these with a better message
        }
        const code = readFileSync(full, 'utf-8');
        // Count only this rule's reports: a file's `eslint-disable` comment
        // naming a rule this bare Linter lacks yields a "Definition for rule
        // … was not found" message that is not a timestamp violation.
        const actual = linter
          .verify(code, config, 'services/bot-client/src/__staleness__/probe.ts')
          .filter(m => m.ruleId === 'test/no-raw-discord-timestamp').length;
        if (actual !== budget) {
          mismatches.push(`${relPath}: budget ${budget}, actual ${actual}`);
        }
      }
      expect(
        mismatches,
        'budget ≠ actual — bank reductions by shrinking the allowlist entry (delete at 0)'
      ).toEqual([]);
    }
  );
});
