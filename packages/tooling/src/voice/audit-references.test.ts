import { EventEmitter } from 'node:events';
import chalk from 'chalk';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import {
  auditReferences,
  classifyDuration,
  MISTRAL_REF_CAP_S,
  NEAR_CAP_MARGIN_S,
  TAKE_LIMIT,
} from './audit-references.js';

interface ProbeOutcome {
  stdout?: string;
  stderr?: string;
  code?: number;
  error?: Error;
}

interface AuditRowFixture {
  slug: string;
  name: string | null;
  voiceReferenceType: string | null;
  voiceReferenceData: Buffer | null;
}

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  writeFile: vi.fn(),
  unlink: vi.fn(),
  mkdtemp: vi.fn(),
  rm: vi.fn(),
  findMany: vi.fn(),
  dispose: vi.fn(),
  validateEnvironment: vi.fn(),
  showEnvironmentBanner: vi.fn(),
  getRailwayDatabaseUrl: vi.fn(),
  probeQueue: [] as ProbeOutcome[],
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

vi.mock('node:fs/promises', () => ({
  writeFile: mocks.writeFile,
  unlink: mocks.unlink,
  mkdtemp: mocks.mkdtemp,
  rm: mocks.rm,
}));

vi.mock('@tzurot/common-types/services/prisma', () => ({
  createPrismaClient: () => ({
    prisma: { personality: { findMany: mocks.findMany } },
    dispose: mocks.dispose,
  }),
}));

vi.mock('../utils/env-runner.js', () => ({
  validateEnvironment: mocks.validateEnvironment,
  showEnvironmentBanner: mocks.showEnvironmentBanner,
  getRailwayDatabaseUrl: mocks.getRailwayDatabaseUrl,
}));

/** Fake ffprobe child: events fire on nextTick, after the probe attaches its listeners. */
function fakeChild(outcome: ProbeOutcome): EventEmitter {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  process.nextTick(() => {
    if (outcome.error !== undefined) {
      child.emit('error', outcome.error);
      return;
    }
    if (outcome.stdout !== undefined) child.stdout.emit('data', Buffer.from(outcome.stdout));
    if (outcome.stderr !== undefined) child.stderr.emit('data', Buffer.from(outcome.stderr));
    child.emit('close', outcome.code ?? 0);
  });
  return child;
}

/** Probe outcome for a successful ffprobe run reporting `seconds`. */
function ok(seconds: number): ProbeOutcome {
  return { stdout: `${seconds}\n`, code: 0 };
}

function row(slug: string, data: string | null): AuditRowFixture {
  return {
    slug,
    name: `${slug}-name`,
    voiceReferenceType: 'audio/mpeg',
    voiceReferenceData: data === null ? null : Buffer.from(data),
  } satisfies AuditRowFixture;
}

/** The console.log argument that carries the JSON report (the one starting with '['). */
function jsonReport(logCalls: unknown[][]): unknown[] {
  const payload = logCalls.map(c => c[0]).find(a => typeof a === 'string' && a.startsWith('['));
  if (typeof payload !== 'string') throw new Error('no JSON report logged');
  return JSON.parse(payload) as unknown[];
}

describe('auditReferences', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalChalkLevel = chalk.level;
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(() => {
    chalk.level = 0;
    mocks.probeQueue.length = 0;
    mocks.spawn.mockReset();
    mocks.spawn.mockImplementation(() => {
      const next = mocks.probeQueue.shift();
      if (next === undefined) throw new Error('unexpected probe: queue empty');
      return fakeChild(next);
    });
    mocks.writeFile.mockReset().mockResolvedValue(undefined);
    mocks.unlink.mockReset().mockResolvedValue(undefined);
    mocks.mkdtemp.mockReset().mockResolvedValue('/fake/voice-refs-audit-dir');
    mocks.rm.mockReset().mockResolvedValue(undefined);
    mocks.findMany.mockReset().mockResolvedValue([]);
    mocks.dispose.mockReset().mockResolvedValue(undefined);
    mocks.validateEnvironment.mockReset();
    mocks.showEnvironmentBanner.mockReset();
    mocks.getRailwayDatabaseUrl.mockReset().mockReturnValue('postgres://dev-fixture');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
    chalk.level = originalChalkLevel;
    vi.restoreAllMocks();
  });

  describe('environment selection', () => {
    it('never calls getRailwayDatabaseUrl for the default env', async () => {
      process.env.DATABASE_URL = 'postgres://sentinel-unchanged';

      await auditReferences();
      await auditReferences({ env: 'local' });

      expect(mocks.getRailwayDatabaseUrl).not.toHaveBeenCalled();
      expect(process.env.DATABASE_URL).toBe('postgres://sentinel-unchanged');
    });

    it('calls getRailwayDatabaseUrl and sets DATABASE_URL for env dev', async () => {
      await auditReferences({ env: 'dev' });

      expect(mocks.getRailwayDatabaseUrl).toHaveBeenCalledWith('dev');
      expect(process.env.DATABASE_URL).toBe('postgres://dev-fixture');
    });
  });

  describe('query shape', () => {
    it('calls findMany with the non-null filter and the TAKE_LIMIT take bound', async () => {
      await auditReferences({ json: true });

      expect(mocks.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { voiceReferenceData: { not: null } },
          take: TAKE_LIMIT,
        })
      );
    });
  });

  describe('--json output', () => {
    it('sorts rows by duration descending with errored probes last', async () => {
      mocks.findMany.mockResolvedValue([
        row('alpha', 'a'),
        row('beta', 'b'),
        row('gamma', 'c'),
        row('delta', 'd'),
      ] satisfies AuditRowFixture[]);
      mocks.probeQueue.push(ok(10), { stderr: 'bad header', code: 1 }, ok(40), ok(20));

      await auditReferences({ json: true });

      const report = jsonReport(logSpy.mock.calls) as Array<Record<string, unknown>>;
      expect(report.map(r => r.slug)).toEqual(['gamma', 'delta', 'alpha', 'beta']);
      expect(report.map(r => r.durationS)).toEqual([40, 20, 10, null]);
    });

    it('carries slug, name, type and sizeBytes on each row', async () => {
      mocks.findMany.mockResolvedValue([row('alpha', 'abcd')] satisfies AuditRowFixture[]);
      mocks.probeQueue.push(ok(5));

      await auditReferences({ json: true });

      const [entry] = jsonReport(logSpy.mock.calls) as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({
        slug: 'alpha',
        name: 'alpha-name',
        type: 'audio/mpeg',
        sizeBytes: 4,
        durationS: 5,
      });
    });
  });

  describe('probe error branches', () => {
    it('reports a spawn error event as durationS null with the spawn message', async () => {
      mocks.findMany.mockResolvedValue([row('alpha', 'a')] satisfies AuditRowFixture[]);
      mocks.probeQueue.push({ error: new Error('boom') });

      await auditReferences({ json: true });

      const [entry] = jsonReport(logSpy.mock.calls) as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({ durationS: null, durationError: 'ffprobe spawn failed: boom' });
    });

    it('reports a non-zero exit with stderr text as the error', async () => {
      mocks.findMany.mockResolvedValue([row('alpha', 'a')] satisfies AuditRowFixture[]);
      mocks.probeQueue.push({ stderr: 'Invalid data found\n', code: 1 });

      await auditReferences({ json: true });

      const [entry] = jsonReport(logSpy.mock.calls) as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({ durationS: null, durationError: 'Invalid data found' });
    });

    it('reports a non-zero exit with empty stderr as ffprobe exit <code>', async () => {
      mocks.findMany.mockResolvedValue([row('alpha', 'a')] satisfies AuditRowFixture[]);
      mocks.probeQueue.push({ code: 3 });

      await auditReferences({ json: true });

      const [entry] = jsonReport(logSpy.mock.calls) as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({ durationS: null, durationError: 'ffprobe exit 3' });
    });

    it('reports non-numeric stdout as ffprobe output not numeric', async () => {
      mocks.findMany.mockResolvedValue([row('alpha', 'a')] satisfies AuditRowFixture[]);
      mocks.probeQueue.push({ stdout: 'N/A\n', code: 0 });

      await auditReferences({ json: true });

      const [entry] = jsonReport(logSpy.mock.calls) as Array<Record<string, unknown>>;
      expect(entry).toMatchObject({
        durationS: null,
        durationError: 'ffprobe output not numeric: N/A',
      });
    });
  });

  describe('row filtering', () => {
    it('skips a row whose voiceReferenceData is null without spawning a probe', async () => {
      mocks.findMany.mockResolvedValue([
        row('kept', 'x'),
        row('skipped', null),
      ] satisfies AuditRowFixture[]);
      mocks.probeQueue.push(ok(12));

      await auditReferences({ json: true });

      expect(mocks.spawn).toHaveBeenCalledTimes(1);
      const report = jsonReport(logSpy.mock.calls) as Array<Record<string, unknown>>;
      expect(report.map(r => r.slug)).toEqual(['kept']);
    });
  });

  describe('table mode', () => {
    it('prints summary counts for over, near-cap and errored rows', async () => {
      mocks.findMany.mockResolvedValue([
        row('over', 'a'),
        row('near', 'b'),
        row('fine', 'c'),
        row('broken', 'd'),
      ] satisfies AuditRowFixture[]);
      mocks.probeQueue.push(
        ok(MISTRAL_REF_CAP_S + 1),
        ok(MISTRAL_REF_CAP_S - NEAR_CAP_MARGIN_S + 0.1),
        ok(5),
        { code: 1 }
      );

      await auditReferences();

      const output = logSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(output).toContain('Total references: 4');
      expect(output).toContain(`Over ${MISTRAL_REF_CAP_S}s cap: 1`);
      expect(output).toContain(`Within ${NEAR_CAP_MARGIN_S}s of cap: 1`);
      expect(output).toContain('Comfortable margin: 1');
      expect(output).toContain('Probe errored: 1');
    });

    it('prints the truncation warning only when findMany returns exactly TAKE_LIMIT rows', async () => {
      const full = Array.from({ length: TAKE_LIMIT }, (_, i) =>
        row(`s${i}`, null)
      ) satisfies AuditRowFixture[];
      mocks.findMany.mockResolvedValueOnce(full);
      await auditReferences();
      const truncatedOutput = logSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(truncatedOutput).toContain('Result truncated');

      logSpy.mockClear();
      mocks.findMany.mockResolvedValueOnce(full.slice(0, TAKE_LIMIT - 1));
      await auditReferences();
      const shortOutput = logSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(shortOutput).not.toContain('Result truncated');
    });
  });

  describe('cleanup', () => {
    it('runs dispose and rm, and rethrows, when findMany rejects', async () => {
      mocks.findMany.mockRejectedValue(new Error('db down'));

      await expect(auditReferences()).rejects.toThrow('db down');

      expect(mocks.dispose).toHaveBeenCalledTimes(1);
      expect(mocks.rm).toHaveBeenCalledWith('/fake/voice-refs-audit-dir', {
        recursive: true,
        force: true,
      });
    });

    it('does not fail the run when unlink rejects', async () => {
      mocks.findMany.mockResolvedValue([row('alpha', 'a')] satisfies AuditRowFixture[]);
      mocks.probeQueue.push(ok(3));
      mocks.unlink.mockRejectedValue(new Error('EBUSY'));

      await expect(auditReferences({ json: true })).resolves.toBeUndefined();
      expect(mocks.rm).toHaveBeenCalledTimes(1);
    });
  });
});

describe('classifyDuration', () => {
  it('classifies null as errored (probe failure)', () => {
    expect(classifyDuration(null)).toBe('errored');
  });

  it('classifies durations comfortably under cap as ok', () => {
    expect(classifyDuration(0)).toBe('ok');
    expect(classifyDuration(15)).toBe('ok');
    expect(classifyDuration(MISTRAL_REF_CAP_S - NEAR_CAP_MARGIN_S - 0.01)).toBe('ok');
  });

  it('classifies durations within the safety margin as near_cap', () => {
    // Just inside the margin → near_cap
    expect(classifyDuration(MISTRAL_REF_CAP_S - NEAR_CAP_MARGIN_S + 0.01)).toBe('near_cap');
    // Exactly at cap → near_cap (still safe, but no headroom)
    expect(classifyDuration(MISTRAL_REF_CAP_S)).toBe('near_cap');
    // Just under by epsilon → near_cap (the lilith-tzel-shani 29.99s case)
    expect(classifyDuration(29.99)).toBe('near_cap');
  });

  it('classifies durations over the cap as over', () => {
    // Just over → over (the ha-shem-keev-ima 31.78s case from prod)
    expect(classifyDuration(MISTRAL_REF_CAP_S + 0.01)).toBe('over');
    expect(classifyDuration(31.78)).toBe('over');
    // Way over → over (the rich-fairbank-meshavesh-astrategi 235s outlier from prod)
    expect(classifyDuration(235)).toBe('over');
  });

  it('boundary is exclusive at the cap (strictly-greater triggers over)', () => {
    // 30.0 is at the cap, not over it — Mistral itself uses "exceeds 30.0",
    // so the boundary is exclusive.
    expect(classifyDuration(MISTRAL_REF_CAP_S)).not.toBe('over');
  });
});
