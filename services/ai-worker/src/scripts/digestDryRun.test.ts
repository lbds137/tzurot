/**
 * Unit tests for the operator dry-run script's `main` (scripts/ is excluded
 * from ESLint by design, so this file's quality gate is the suite +
 * typecheck). Every external boundary is mocked; the argv parser and the
 * report renderer stay real. `main` is importable only because the script
 * guards its module-level entry invocation behind the same `isEntry` check
 * `rebuildPromptSample.ts` uses — under vitest `process.argv[1]` is the test
 * runner, so importing the module runs nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { DB_POOL_DEFAULTS } from '@tzurot/common-types/services/poolConfig';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { DigestCandidatePair } from '@tzurot/common-types/services/recentDaysDigestSelection';
import { createPrismaClient } from '@tzurot/common-types/services/prisma';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { getConfig } from '@tzurot/common-types/config/config';
import { loadDigestPairForDryRun } from '@tzurot/common-types/services/recentDaysDigestSelection';
import { resolveSystemModelRoute } from '../services/systemModel/systemModelCall.js';
import type { SystemModelInvoker } from '../services/systemModel/systemModelCall.js';
import { makeRecentDaysDigestInvoker } from '../services/recentDaysDigest/makeRecentDaysDigestInvoker.js';
import {
  dryRunDigestForPair,
  printDryRunReport,
} from '../services/recentDaysDigest/recentDaysDigestDryRun.js';
import type { DryRunReport } from '../services/recentDaysDigest/recentDaysDigestDryRun.js';
import { main } from './digestDryRun.js';

const { dispose, sentinelPrisma, sentinelInvoker, settingsInstances } = vi.hoisted(() => {
  const settingsInstances: Array<{ prisma: unknown; prime: Mock }> = [];
  return {
    dispose: vi.fn(async () => {}),
    sentinelPrisma: { __sentinelPrisma: true } as unknown as PrismaClient,
    sentinelInvoker: Object.assign(async (_prompt: string) => null, {
      __sentinelInvoker: true,
    }) as unknown as SystemModelInvoker,
    settingsInstances,
  };
});

vi.mock('@tzurot/common-types/services/prisma', () => ({
  createPrismaClient: vi.fn(() => ({ prisma: sentinelPrisma, dispose })),
}));

vi.mock('@tzurot/common-types/services/SystemSettingsService', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/services/SystemSettingsService')
  >('@tzurot/common-types/services/SystemSettingsService');
  class SystemSettingsServiceStub {
    readonly prime: Mock = vi.fn(async () => {});
    constructor(readonly prisma: unknown) {
      settingsInstances.push(this);
    }
  }
  return {
    SystemSettingsService: SystemSettingsServiceStub,
    registerSystemSettings: vi.fn(),
    // The real reset: it nulls the REAL module's ambient let, so the ambient
    // singleton cannot leak across suites.
    resetSystemSettingsRegistration: actual.resetSystemSettingsRegistration,
  };
});

vi.mock('@tzurot/common-types/config/config', () => ({
  getConfig: vi.fn(() => ({ ZAI_CODING_API_KEY: 'test-zai-key' })),
}));

vi.mock('@tzurot/common-types/services/recentDaysDigestSelection', () => ({
  loadDigestPairForDryRun: vi.fn(),
}));

vi.mock('../services/systemModel/systemModelCall.js', () => ({
  resolveSystemModelRoute: vi.fn(),
}));

vi.mock('../services/recentDaysDigest/makeRecentDaysDigestInvoker.js', () => ({
  makeRecentDaysDigestInvoker: vi.fn(() => sentinelInvoker),
}));

vi.mock('../services/recentDaysDigest/recentDaysDigestDryRun.js', async () => {
  const actual = await vi.importActual<
    typeof import('../services/recentDaysDigest/recentDaysDigestDryRun.js')
  >('../services/recentDaysDigest/recentDaysDigestDryRun.js');
  return {
    dryRunDigestForPair: vi.fn(),
    printDryRunReport: actual.printDryRunReport,
  };
});

const USAGE_LINE =
  'Usage: tsx digestDryRun.ts --persona PERSONA_UUID --personality PERSONALITY_SLUG';

const pairFixture: DigestCandidatePair = {
  personaId: 'persona-1',
  personalityId: 'personality-1',
  personalitySlug: 'companion',
  ownerId: 'owner-1',
  ownerTimezone: 'UTC',
  personaName: 'Test Persona',
  personaPreferredName: null,
  personalityName: 'Companion',
  personalityDisplayName: null,
  epoch: null,
  newestRowAt: new Date('2026-12-31T00:00:00.000Z'),
  windowRowCount: 12,
  digestId: null,
  digestStatus: null,
  digestAttempts: null,
  sourceWatermark: null,
  generatedAt: null,
  requestedAt: null,
};

function makeReport(): DryRunReport {
  return {
    pair: {
      personaName: pairFixture.personaName,
      personalityName: pairFixture.personalityName,
      ownerTimezone: pairFixture.ownerTimezone ?? 'UTC',
    },
    window: {
      rowCount: 12,
      windowStart: new Date('2026-12-25T00:00:00.000Z'),
      sourceWatermark: new Date('2026-12-31T00:00:00.000Z'),
      truncated: false,
      inputTokens: 1234,
    },
    outcome: {
      kind: 'success',
      text: 'digest text',
      model: 'test-model',
      promptVersion: 1,
      firstPass: {
        raw: 'raw model output',
        parsed: 'digest text',
        validation: null,
        lengthState: null,
        tokensIn: 1234,
        tokensOut: 56,
        latencyMs: 4321,
      },
    },
  };
}

function stubArgv(scriptArgs: string[]): void {
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'digestDryRun.ts', ...scriptArgs]);
}

function stubValidRoute(): { provider: AIProvider; apiKey?: string } {
  const route: { provider: AIProvider; apiKey?: string } = {
    provider: AIProvider.ZaiCoding,
    apiKey: 'test-zai-key',
  };
  vi.mocked(resolveSystemModelRoute).mockReturnValue(route);
  return route;
}

describe('digestDryRun main', () => {
  let exitCodeBefore: number | string | null | undefined;

  beforeEach(() => {
    exitCodeBefore = process.exitCode;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    resetSystemSettingsRegistration();
    settingsInstances.length = 0;
    process.exitCode = exitCodeBefore;
  });

  it('happy path: primes settings over the transient pool, runs the pair, prints the real report, disposes', async () => {
    stubArgv(['--persona', pairFixture.personaId, '--personality', pairFixture.personalitySlug]);
    const route = stubValidRoute();
    vi.mocked(loadDigestPairForDryRun).mockResolvedValue(pairFixture);
    const report = makeReport();
    vi.mocked(dryRunDigestForPair).mockResolvedValue(report);

    await main();

    expect(createPrismaClient).toHaveBeenCalledWith({ max: DB_POOL_DEFAULTS.TRANSIENT_MAX });
    expect(settingsInstances).toHaveLength(1);
    expect(settingsInstances[0]?.prisma).toBe(sentinelPrisma);
    expect(settingsInstances[0]?.prime).toHaveBeenCalledTimes(1);
    expect(registerSystemSettings).toHaveBeenCalledWith(settingsInstances[0]);
    expect(settingsInstances[0]?.prime.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(registerSystemSettings).mock.invocationCallOrder[0]
    );
    expect(loadDigestPairForDryRun).toHaveBeenCalledWith(sentinelPrisma, {
      personaId: pairFixture.personaId,
      personalitySlug: pairFixture.personalitySlug,
    });
    expect(makeRecentDaysDigestInvoker).toHaveBeenCalledWith(route);
    expect(dryRunDigestForPair).toHaveBeenCalledWith(sentinelPrisma, {
      pair: pairFixture,
      invoke: sentinelInvoker,
      now: expect.any(Date),
    });
    expect(console.log).toHaveBeenCalledWith(printDryRunReport(report));
    expect(console.error).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(process.exitCode).not.toBe(1);
  });

  it('bad args: usage and reason to console.error, exitCode 1, no client ever created', async () => {
    stubArgv([]);

    await main();

    expect(console.error).toHaveBeenCalledWith(USAGE_LINE);
    expect(console.error).toHaveBeenCalledWith('missing --persona');
    expect(process.exitCode).toBe(1);
    expect(createPrismaClient).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
  });

  it('non-zai-coding route: refusal to console.error, exitCode 1, disposes, pair never loaded', async () => {
    stubArgv(['--persona', pairFixture.personaId, '--personality', pairFixture.personalitySlug]);
    vi.mocked(resolveSystemModelRoute).mockReturnValue({ provider: AIProvider.OpenRouter });

    await main();

    expect(console.error).toHaveBeenCalledWith(
      "Refusing: the 'extractionProvider' system setting is not 'zai-coding'."
    );
    expect(process.exitCode).toBe(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(loadDigestPairForDryRun).not.toHaveBeenCalled();
    expect(dryRunDigestForPair).not.toHaveBeenCalled();
  });

  it('non-zai-coding route with the ZAI key unset: missing-key refusal, exitCode 1, disposes, pair never loaded', async () => {
    stubArgv(['--persona', pairFixture.personaId, '--personality', pairFixture.personalitySlug]);
    // The refusal arm reads only this key off the config; the rest of the env
    // shape is irrelevant to the arm under test.
    vi.mocked(getConfig).mockReturnValue({
      ZAI_CODING_API_KEY: undefined,
    } as ReturnType<typeof getConfig>);
    vi.mocked(resolveSystemModelRoute).mockReturnValue({ provider: AIProvider.OpenRouter });

    await main();

    expect(console.error).toHaveBeenCalledWith(
      'Refusing: ZAI_CODING_API_KEY is not set in this environment.'
    );
    expect(process.exitCode).toBe(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(loadDigestPairForDryRun).not.toHaveBeenCalled();
    expect(dryRunDigestForPair).not.toHaveBeenCalled();
  });

  it('no resolvable pair: refusal to console.error, exitCode 1, disposes', async () => {
    stubArgv(['--persona', pairFixture.personaId, '--personality', pairFixture.personalitySlug]);
    stubValidRoute();
    vi.mocked(loadDigestPairForDryRun).mockResolvedValue(null);

    await main();

    expect(console.error).toHaveBeenCalledWith(
      `No such pair, or no source rows in the window (persona=${pairFixture.personaId} personality=${pairFixture.personalitySlug}).`
    );
    expect(process.exitCode).toBe(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(dryRunDigestForPair).not.toHaveBeenCalled();
  });

  it("a dry-run rejection propagates out of main — the entry catch wrapper stays the script entry's job", async () => {
    stubArgv(['--persona', pairFixture.personaId, '--personality', pairFixture.personalitySlug]);
    stubValidRoute();
    vi.mocked(loadDigestPairForDryRun).mockResolvedValue(pairFixture);
    vi.mocked(dryRunDigestForPair).mockRejectedValue(new Error('dry run exploded'));

    await expect(main()).rejects.toThrow('dry run exploded');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('entry invocation: a dry-run rejection reaches the entry catch — error logged, exitCode 1', async () => {
    // Point argv[1] at the script's own absolute path so the guarded
    // module-level `main().catch(...)` fires for real on a fresh import.
    const scriptPath = new URL('./digestDryRun.ts', import.meta.url).pathname;
    vi.spyOn(process, 'argv', 'get').mockReturnValue([
      'node',
      scriptPath,
      '--persona',
      pairFixture.personaId,
      '--personality',
      pairFixture.personalitySlug,
    ]);
    stubValidRoute();
    vi.mocked(loadDigestPairForDryRun).mockResolvedValue(pairFixture);
    const entryError = new Error('entry exploded');
    vi.mocked(dryRunDigestForPair).mockRejectedValue(entryError);

    vi.resetModules();
    await import('./digestDryRun.js');

    // `main()` runs unawaited at module level; flush its async chain here so
    // afterEach's argv-spy restore cannot race it.
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(console.error).toHaveBeenCalledWith(entryError);
  });
});
