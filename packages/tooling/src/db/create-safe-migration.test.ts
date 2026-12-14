import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createSafeMigration,
  sanitizeMigrationSql,
  generateMigrationTimestamp,
  computeFileChecksum,
  reconcileMigrationChecksum,
} from './create-safe-migration.js';
import { createPrismaClient } from '@tzurot/common-types/services/prisma';

const mockDispose = vi.fn();

// Mock common-types for reconcileMigrationChecksum tests
vi.mock('@tzurot/common-types/services/poolConfig', () => ({
  DB_POOL_DEFAULTS: { TRANSIENT_MAX: 5 },
}));
vi.mock('@tzurot/common-types/services/prisma', () => ({
  createPrismaClient: vi.fn(),
}));

const flowMocks = vi.hoisted(() => ({
  validateEnvironment: vi.fn(),
  showEnvironmentBanner: vi.fn(),
  runPrismaCommand: vi.fn(),
  cleanEnvForNpx: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  readdirSync: vi.fn(),
  statSync: vi.fn(),
  mkdirSync: vi.fn(),
  spawn: vi.fn(),
  createInterface: vi.fn(),
}));

// createSafeMigration's flow runs through these process/filesystem/database boundaries only.
vi.mock('../utils/env-runner.js', () => ({
  validateEnvironment: flowMocks.validateEnvironment,
  showEnvironmentBanner: flowMocks.showEnvironmentBanner,
  runPrismaCommand: flowMocks.runPrismaCommand,
  cleanEnvForNpx: flowMocks.cleanEnvForNpx,
}));
vi.mock('node:fs', () => ({
  readFileSync: flowMocks.readFileSync,
  writeFileSync: flowMocks.writeFileSync,
  readdirSync: flowMocks.readdirSync,
  statSync: flowMocks.statSync,
  mkdirSync: flowMocks.mkdirSync,
}));
vi.mock('node:child_process', () => ({
  spawn: flowMocks.spawn,
}));
vi.mock('node:readline', () => ({
  createInterface: flowMocks.createInterface,
}));

/**
 * Tests for create-safe-migration
 *
 * The core sanitization logic is tested directly via the exported `sanitizeMigrationSql`.
 * The timestamp generation is tested for format correctness.
 * The full command flow (createSafeMigration) is driven through mocked
 * fs/child_process/env-runner/readline boundaries.
 */

describe('sanitizeMigrationSql', () => {
  const defaultPatterns = [
    {
      pattern: 'DROP INDEX.*idx_memories_embedding',
      reason: 'IVFFlat vector index cannot be represented in Prisma schema',
      action: 'remove' as const,
    },
    {
      pattern: 'CREATE INDEX.*memories_chunk_group_id_idx(?!.*WHERE)',
      reason: 'Prisma generates non-partial index, but we need the partial version',
      action: 'remove' as const,
    },
    {
      pattern: 'DROP INDEX.*memories_chunk_group_id_idx',
      reason: 'Partial index cannot be represented in Prisma schema',
      action: 'remove' as const,
    },
  ];

  describe('vector index protection', () => {
    it('should remove DROP INDEX for protected vector index', () => {
      const sql = `-- DropIndex
DROP INDEX "idx_memories_embedding";

-- AlterTable
ALTER TABLE "test" ADD COLUMN "foo" TEXT;
`;

      const { sanitized, removed } = sanitizeMigrationSql(sql, defaultPatterns);

      expect(removed).toHaveLength(1);
      expect(removed[0].statement).toContain('idx_memories_embedding');
      expect(removed[0].reason).toContain('IVFFlat');
      expect(sanitized).toContain('-- REMOVED:');
      expect(sanitized).toContain('ALTER TABLE "test"');
    });
  });

  describe('partial index protection', () => {
    it('should remove CREATE INDEX without WHERE clause for partial index', () => {
      const sql = `-- CreateIndex
CREATE INDEX "memories_chunk_group_id_idx" ON "memories"("chunk_group_id");

-- AlterTable
ALTER TABLE "test" ADD COLUMN "bar" TEXT;
`;

      const { sanitized, removed } = sanitizeMigrationSql(sql, defaultPatterns);

      expect(removed).toHaveLength(1);
      expect(removed[0].statement).toContain('memories_chunk_group_id_idx');
      expect(removed[0].reason).toContain('non-partial');
      expect(sanitized).toContain('-- REMOVED:');
      expect(sanitized).toContain('ALTER TABLE "test"');
    });

    it('should NOT remove CREATE INDEX with WHERE clause (proper partial index)', () => {
      const sql = `-- CreateIndex (proper partial index)
CREATE INDEX "memories_chunk_group_id_idx" ON "memories"("chunk_group_id") WHERE "chunk_group_id" IS NOT NULL;
`;

      const { sanitized, removed } = sanitizeMigrationSql(sql, defaultPatterns);

      expect(removed).toHaveLength(0);
      expect(sanitized).not.toContain('-- REMOVED:');
      expect(sanitized).toContain('WHERE');
    });

    it('should remove DROP INDEX for partial index', () => {
      const sql = `-- DropIndex
DROP INDEX "memories_chunk_group_id_idx";

-- AlterTable
ALTER TABLE "test" ADD COLUMN "baz" TEXT;
`;

      const { sanitized, removed } = sanitizeMigrationSql(sql, defaultPatterns);

      expect(removed).toHaveLength(1);
      expect(removed[0].statement).toContain('memories_chunk_group_id_idx');
      expect(sanitized).toContain('-- REMOVED:');
    });
  });

  describe('multiple patterns', () => {
    it('should handle multiple dangerous patterns in one migration', () => {
      const sql = `-- DropIndex
DROP INDEX "idx_memories_embedding";

-- DropIndex
DROP INDEX "memories_chunk_group_id_idx";

-- AlterTable
ALTER TABLE "test" ADD COLUMN "foo" TEXT;
`;

      const { sanitized, removed } = sanitizeMigrationSql(sql, defaultPatterns);

      expect(removed).toHaveLength(2);
      expect(removed.some(r => r.statement.includes('idx_memories_embedding'))).toBe(true);
      expect(removed.some(r => r.statement.includes('memories_chunk_group_id_idx'))).toBe(true);
      // Both lines should be marked as removed
      expect((sanitized.match(/-- REMOVED:/g) || []).length).toBe(2);
    });
  });

  describe('no matches', () => {
    it('should return empty removed array when no patterns match', () => {
      const sql = `-- AlterTable
ALTER TABLE "users" ADD COLUMN "email" TEXT;

-- CreateIndex
CREATE INDEX "users_email_idx" ON "users"("email");
`;

      const { sanitized, removed } = sanitizeMigrationSql(sql, defaultPatterns);

      expect(removed).toHaveLength(0);
      expect(sanitized).not.toContain('-- REMOVED:');
      expect(sanitized).toBe(sql);
    });

    it('should work with empty patterns array', () => {
      const sql = `DROP INDEX "idx_memories_embedding";`;

      const { sanitized, removed } = sanitizeMigrationSql(sql, []);

      expect(removed).toHaveLength(0);
      expect(sanitized).toBe(sql);
    });
  });

  describe('formatting', () => {
    it('should clean up multiple blank lines left by removals', () => {
      const sql = `-- DropIndex
DROP INDEX "idx_memories_embedding";



-- AlterTable
ALTER TABLE "test" ADD COLUMN "foo" TEXT;
`;

      const { sanitized } = sanitizeMigrationSql(sql, defaultPatterns);

      // Should not have more than 2 consecutive newlines
      expect(sanitized).not.toMatch(/\n{4,}/);
    });

    it('should preserve line context in removed statements', () => {
      const sql = `-- This is a comment before
DROP INDEX "idx_memories_embedding"; -- inline comment
-- This is a comment after`;

      const { removed } = sanitizeMigrationSql(sql, defaultPatterns);

      expect(removed).toHaveLength(1);
      // The full line including inline comment should be captured
      expect(removed[0].statement).toContain('inline comment');
    });
  });

  describe('custom patterns', () => {
    it('should handle custom patterns', () => {
      const customPatterns = [
        {
          pattern: 'DROP TABLE.*deprecated_table',
          reason: 'Custom protection for deprecated table',
          action: 'remove' as const,
        },
      ];

      const sql = `DROP TABLE "deprecated_table";

ALTER TABLE "users" ADD COLUMN "new_col" TEXT;
`;

      const { sanitized, removed } = sanitizeMigrationSql(sql, customPatterns);

      expect(removed).toHaveLength(1);
      expect(removed[0].reason).toContain('Custom protection');
      expect(sanitized).toContain('-- REMOVED:');
    });
  });

  describe('case insensitivity', () => {
    it('should match patterns case-insensitively', () => {
      const sql = `drop index "idx_memories_embedding";`;

      const { removed } = sanitizeMigrationSql(sql, defaultPatterns);

      expect(removed).toHaveLength(1);
    });
  });
});

describe('generateMigrationTimestamp', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should produce a 14-digit YYYYMMDDHHMMSS string', () => {
    const ts = generateMigrationTimestamp();
    expect(ts).toMatch(/^\d{14}$/);
  });

  it('should match the current local date/time', () => {
    vi.useFakeTimers();
    const fakeDate = new Date('2026-03-15T09:05:07.000Z');
    vi.setSystemTime(fakeDate);

    const ts = generateMigrationTimestamp();

    // Build expected from local time (same as the function does)
    const pad = (n: number): string => String(n).padStart(2, '0');
    const expected =
      String(fakeDate.getFullYear()) +
      pad(fakeDate.getMonth() + 1) +
      pad(fakeDate.getDate()) +
      pad(fakeDate.getHours()) +
      pad(fakeDate.getMinutes()) +
      pad(fakeDate.getSeconds());

    expect(ts).toBe(expected);
  });

  it('should produce exactly 14 characters for any date', () => {
    vi.useFakeTimers();
    // Use a date with single-digit month/day/hour/minute/second in UTC
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));

    const ts = generateMigrationTimestamp();
    expect(ts).toHaveLength(14);
    // Every component should be zero-padded (no single digits in output)
    expect(ts).toMatch(/^\d{14}$/);
  });
});

describe('computeFileChecksum', () => {
  it('should produce a 64-character hex SHA-256 digest', () => {
    const checksum = computeFileChecksum('test content');
    expect(checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('should produce deterministic output for the same input', () => {
    const a = computeFileChecksum('migration SQL content');
    const b = computeFileChecksum('migration SQL content');
    expect(a).toBe(b);
  });

  it('should produce different output for different input', () => {
    const original = computeFileChecksum('DROP INDEX "idx_memories_embedding";');
    const sanitized = computeFileChecksum('-- REMOVED: DROP INDEX "idx_memories_embedding";');
    expect(original).not.toBe(sanitized);
  });
});

describe('reconcileMigrationChecksum', () => {
  let mockExecuteRaw: ReturnType<typeof vi.fn>;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecuteRaw = vi.fn();
    vi.mocked(createPrismaClient).mockReturnValue({
      prisma: { $executeRaw: mockExecuteRaw },
      dispose: mockDispose,
    } as never);
    mockDispose.mockResolvedValue(undefined as never);
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
  });

  it('should update checksum via $executeRaw when migration exists', async () => {
    mockExecuteRaw.mockResolvedValue(1);

    await reconcileMigrationChecksum('/migrations/20260228015810_test_migration', 'sanitized SQL');

    expect(createPrismaClient).toHaveBeenCalled();
    expect(mockExecuteRaw).toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Checksum reconciled'));
  });

  it('should be a no-op when no matching row exists (migration not yet applied)', async () => {
    mockExecuteRaw.mockResolvedValue(0); // No rows updated

    await reconcileMigrationChecksum('/migrations/20260228015810_new_migration', 'SQL content');

    expect(mockExecuteRaw).toHaveBeenCalled();
    // Still logs success — the UPDATE ran fine, just matched 0 rows
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Checksum reconciled'));
  });

  it('should handle DB errors non-fatally', async () => {
    mockExecuteRaw.mockRejectedValue(new Error('Connection refused'));

    await reconcileMigrationChecksum('/migrations/20260228015810_test_migration', 'SQL content');

    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('Could not reconcile checksum')
    );
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Connection refused'));
  });

  it('should disconnect in finally block even after error', async () => {
    mockExecuteRaw.mockRejectedValue(new Error('DB error'));

    await reconcileMigrationChecksum('/migrations/20260228015810_test_migration', 'SQL content');

    expect(mockDispose).toHaveBeenCalled();
  });

  it('should handle dispose failure silently', async () => {
    mockExecuteRaw.mockResolvedValue(1);
    mockDispose.mockRejectedValue(new Error('Already disconnected'));

    // Should not throw
    await reconcileMigrationChecksum('/migrations/20260228015810_test_migration', 'SQL content');

    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Checksum reconciled'));
  });
});

// ---------------------------------------------------------------------------
// createSafeMigration flow (boundaries mocked; helpers stay unexported)
// ---------------------------------------------------------------------------

const NON_INTERACTIVE = 'the environment is non-interactive';
const NEW_DIR = 'prisma/migrations/20260101000000_new';
const DEFAULT_DRIFT = '{"ignorePatterns":[]}';

let answer = '';
let savedIsTTY: PropertyDescriptor | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;

function textOf(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
}

function setTTY(value: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
}

/** readFileSync dispatched by path: drift-ignore.json and migration.sql only. */
function mockFs({ sql, drift = DEFAULT_DRIFT }: { sql?: string; drift?: string | Error }): void {
  flowMocks.readFileSync.mockImplementation((path: string) => {
    if (path.endsWith('drift-ignore.json')) {
      if (drift instanceof Error) {
        throw drift;
      }
      return drift;
    }
    if (path.endsWith('migration.sql') && sql !== undefined) {
      return sql;
    }
    throw new Error(`unexpected read: ${path}`);
  });
}

/** A single migration directory exists and prisma migrate dev succeeds. */
function oneMigrationDir(): void {
  flowMocks.runPrismaCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  flowMocks.readdirSync.mockReturnValue(['20260101000000_new']);
  flowMocks.statSync.mockReturnValue({ isDirectory: () => true });
}

/** prisma migrate dev fails with the non-interactive sentinel, then migrate status returns statusStdout. */
function fallbackTo(statusStdout: string): void {
  flowMocks.runPrismaCommand
    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: NON_INTERACTIVE })
    .mockResolvedValueOnce({ exitCode: 0, stdout: statusStdout, stderr: '' });
}

/** Fake child process: listeners attach synchronously after spawn returns, events fire on nextTick. */
function fakeChild(opts: {
  stdout?: string;
  stderr?: string;
  code?: number;
  error?: Error;
}): EventEmitter {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  process.nextTick(() => {
    if (opts.error !== undefined) {
      child.emit('error', opts.error);
      return;
    }
    if (opts.stdout !== undefined) {
      child.stdout.emit('data', Buffer.from(opts.stdout));
    }
    if (opts.stderr !== undefined) {
      child.stderr.emit('data', Buffer.from(opts.stderr));
    }
    child.emit('close', opts.code ?? 0);
  });
  return child;
}

describe('createSafeMigration', () => {
  beforeEach(() => {
    for (const fn of Object.values(flowMocks)) {
      fn.mockReset();
    }
    answer = '';
    savedIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    setTTY(false);

    flowMocks.cleanEnvForNpx.mockReturnValue({});
    flowMocks.runPrismaCommand.mockResolvedValue({
      exitCode: 0,
      stdout: 'No pending changes',
      stderr: '',
    });
    flowMocks.readdirSync.mockReturnValue([]);
    flowMocks.statSync.mockReturnValue({ isDirectory: () => false });
    flowMocks.createInterface.mockReturnValue({
      question: (_q: string, cb: (a: string) => void) => cb(answer),
      close: vi.fn(),
    });
    mockFs({});

    // Throwing stub: execution stops where production stops.
    vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
      throw new Error(`process.exit:${code}`);
    });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedIsTTY !== undefined) {
      Object.defineProperty(process.stdin, 'isTTY', savedIsTTY);
    } else {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  describe('name resolution', () => {
    it('rejects an invalid name without running prisma', async () => {
      await expect(createSafeMigration({ name: 'Bad-Name' })).rejects.toThrow('process.exit:1');

      expect(textOf(errorSpy)).toContain('Invalid migration name');
      expect(flowMocks.runPrismaCommand).not.toHaveBeenCalled();
    });

    it('exits when no name is given and stdin is not a TTY', async () => {
      await expect(createSafeMigration()).rejects.toThrow('process.exit:1');

      expect(textOf(errorSpy)).toContain('non-interactive mode');
      expect(flowMocks.runPrismaCommand).not.toHaveBeenCalled();
    });

    it('trims the prompted name and uses it', async () => {
      setTTY(true);
      answer = '  add_thing  ';

      await createSafeMigration();

      expect(flowMocks.runPrismaCommand).toHaveBeenCalledWith('local', 'migrate', [
        'dev',
        '--create-only',
        '--name',
        'add_thing',
      ]);
    });

    it('exits when the prompted answer is empty', async () => {
      setTTY(true);
      answer = '   ';

      await expect(createSafeMigration()).rejects.toThrow('process.exit:1');

      expect(textOf(errorSpy)).toContain('Migration name is required');
    });
  });

  describe('environment defaults', () => {
    it('defaults env to local for validation, banner and prisma', async () => {
      await createSafeMigration({ name: 'add_thing' });

      expect(flowMocks.validateEnvironment).toHaveBeenCalledWith('local');
      expect(flowMocks.showEnvironmentBanner).toHaveBeenCalledWith('local');
      expect(flowMocks.runPrismaCommand.mock.calls[0][0]).toBe('local');
    });

    it('threads an explicit env through', async () => {
      await createSafeMigration({ name: 'add_thing', env: 'dev' });

      expect(flowMocks.validateEnvironment).toHaveBeenCalledWith('dev');
      expect(flowMocks.showEnvironmentBanner).toHaveBeenCalledWith('dev');
      expect(flowMocks.runPrismaCommand.mock.calls[0][0]).toBe('dev');
    });
  });

  describe('migrate dev success path', () => {
    it('selects the newest migration directory and skips files and old dirs', async () => {
      flowMocks.runPrismaCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
      flowMocks.readdirSync.mockReturnValue([
        '20250101000000_old',
        '20260101000000_new',
        'README.md',
        '20270101000000_file',
      ]);
      flowMocks.statSync.mockImplementation((path: string) => ({
        isDirectory: () => /(20250101000000_old|20260101000000_new)$/.test(path),
      }));
      mockFs({ sql: 'CREATE TABLE x();\n' });

      await createSafeMigration({ name: 'add_thing' });

      expect(flowMocks.readFileSync).toHaveBeenCalledWith(`${NEW_DIR}/migration.sql`, 'utf-8');
      expect(flowMocks.readFileSync).toHaveBeenCalledWith(
        expect.stringMatching(/prisma\/drift-ignore\.json$/),
        'utf-8'
      );
      expect(textOf(logSpy)).toContain('20260101000000_new');
      expect(textOf(logSpy)).not.toContain('20270101000000_file');
    });

    it('returns normally on "No pending changes" without reading the directory', async () => {
      await createSafeMigration({ name: 'add_thing' });

      expect(textOf(logSpy)).toContain('No schema changes detected');
      expect(flowMocks.readdirSync).not.toHaveBeenCalled();
    });
  });

  describe('migrate dev failures', () => {
    it('exits when migrate dev fails without the non-interactive sentinel', async () => {
      flowMocks.runPrismaCommand.mockResolvedValue({ exitCode: 1, stdout: 'boom', stderr: '' });

      await expect(createSafeMigration({ name: 'add_thing' })).rejects.toThrow('process.exit:1');

      expect(textOf(errorSpy)).toContain('Failed to create migration');
      expect(flowMocks.spawn).not.toHaveBeenCalled();
    });

    it('exits when the created migration directory cannot be read', async () => {
      flowMocks.runPrismaCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
      flowMocks.readdirSync.mockImplementation(() => {
        throw new Error('ENOENT');
      });

      await expect(createSafeMigration({ name: 'add_thing' })).rejects.toThrow('process.exit:1');

      expect(textOf(errorSpy)).toContain('Could not find created migration');
    });

    it('exits when migration.sql cannot be read', async () => {
      oneMigrationDir();
      mockFs({ sql: undefined });

      await expect(createSafeMigration({ name: 'add_thing' })).rejects.toThrow('process.exit:1');

      expect(textOf(errorSpy)).toContain('Could not read');
    });
  });

  describe('diff fallback', () => {
    it('falls back when the sentinel appears only in stderr', async () => {
      fallbackTo('');
      flowMocks.spawn.mockImplementation(() => fakeChild({ stdout: 'CREATE TABLE x();', code: 0 }));

      await createSafeMigration({ name: 'add_thing' });

      expect(flowMocks.runPrismaCommand).toHaveBeenNthCalledWith(2, 'local', 'migrate', ['status']);
      expect(flowMocks.spawn).toHaveBeenCalledWith(
        'npx',
        [
          'prisma',
          'migrate',
          'diff',
          '--from-config-datasource',
          '--to-schema',
          './prisma/schema.prisma',
          '--script',
        ],
        expect.objectContaining({ shell: false })
      );
    });

    it('exits when migrate status reports unapplied migrations', async () => {
      fallbackTo('2 migrations have not yet been applied');

      await expect(createSafeMigration({ name: 'add_thing' })).rejects.toThrow('process.exit:1');

      expect(textOf(errorSpy)).toContain('Pending migrations detected');
      expect(flowMocks.spawn).not.toHaveBeenCalled();
    });

    it('writes the diff SQL into a new timestamped migration directory', async () => {
      fallbackTo('');
      flowMocks.spawn.mockImplementation(() => fakeChild({ stdout: 'CREATE TABLE x();', code: 0 }));

      await createSafeMigration({ name: 'add_thing' });

      expect(flowMocks.mkdirSync).toHaveBeenCalledWith(
        expect.stringMatching(/prisma\/migrations\/\d{14}_add_thing$/),
        { recursive: true }
      );
      expect(flowMocks.writeFileSync).toHaveBeenCalledWith(
        expect.stringMatching(/\d{14}_add_thing\/migration\.sql$/),
        'CREATE TABLE x();\n'
      );
    });

    it('exits when prisma migrate diff exits non-zero', async () => {
      fallbackTo('');
      flowMocks.spawn.mockImplementation(() => fakeChild({ stdout: '', code: 2 }));

      await expect(createSafeMigration({ name: 'add_thing' })).rejects.toThrow('process.exit:1');

      expect(textOf(errorSpy)).toContain('prisma migrate diff failed');
    });

    it.each(['', '-- This is an empty migration.'])(
      'reports no changes and writes nothing for diff output %j',
      async diffOutput => {
        fallbackTo('');
        flowMocks.spawn.mockImplementation(() => fakeChild({ stdout: diffOutput, code: 0 }));

        await createSafeMigration({ name: 'add_thing' });

        expect(textOf(logSpy)).toContain('No schema changes detected');
        expect(flowMocks.mkdirSync).not.toHaveBeenCalled();
      }
    );

    it('rejects with the spawn error and logs it when the child emits error', async () => {
      fallbackTo('');
      flowMocks.spawn.mockImplementation(() => fakeChild({ error: new Error('spawn ENOENT') }));

      await expect(createSafeMigration({ name: 'add_thing' })).rejects.toThrow('spawn ENOENT');

      expect(textOf(errorSpy)).toContain('Failed to spawn');
    });

    it('forwards child stderr to process.stderr', async () => {
      fallbackTo('');
      flowMocks.spawn.mockImplementation(() =>
        fakeChild({ stdout: 'CREATE TABLE x();', stderr: 'warn text', code: 0 })
      );

      await createSafeMigration({ name: 'add_thing' });

      expect(stderrSpy).toHaveBeenCalledWith(Buffer.from('warn text'));
    });
  });

  describe('sanitization and reconcile', () => {
    let reconcileExecuteRaw: ReturnType<typeof vi.fn>;

    /** The migration SQL the flow wrote, which is what the reconcile must checksum. */
    function writtenSql(): string {
      return String(flowMocks.writeFileSync.mock.calls[0][1]);
    }

    beforeEach(() => {
      flowMocks.spawn.mockReset();
      vi.mocked(createPrismaClient).mockClear();
      reconcileExecuteRaw = vi.fn().mockResolvedValue(1);
      vi.mocked(createPrismaClient).mockReturnValue({
        prisma: { $executeRaw: reconcileExecuteRaw },
        dispose: mockDispose,
      } as never);
      mockDispose.mockResolvedValue(undefined as never);
    });

    it('removes a matching line, rewrites the file and runs the reconcile', async () => {
      oneMigrationDir();
      mockFs({
        sql: 'DROP INDEX "idx_custom";\nCREATE TABLE x();\n',
        drift: JSON.stringify({
          ignorePatterns: [
            { pattern: 'DROP INDEX.*idx_custom', reason: 'custom reason', action: 'remove' },
          ],
        }),
      });

      await createSafeMigration({ name: 'add_thing' });

      expect(flowMocks.writeFileSync).toHaveBeenCalledWith(
        `${NEW_DIR}/migration.sql`,
        expect.stringContaining('-- REMOVED:')
      );
      expect(createPrismaClient).toHaveBeenCalled();
      // Tagged template: (strings, checksum, migrationName)
      expect(reconcileExecuteRaw).toHaveBeenCalledWith(
        expect.anything(),
        computeFileChecksum(writtenSql()),
        '20260101000000_new'
      );
    });

    it('reports no dangerous patterns and skips the rewrite and reconcile when nothing matches', async () => {
      oneMigrationDir();
      mockFs({ sql: 'CREATE TABLE x();\n' });

      await createSafeMigration({ name: 'add_thing' });

      expect(textOf(logSpy)).toContain('No dangerous patterns found');
      expect(flowMocks.writeFileSync).not.toHaveBeenCalled();
      expect(createPrismaClient).not.toHaveBeenCalled();
    });

    it('falls back to the hardcoded patterns when drift-ignore.json cannot be read', async () => {
      oneMigrationDir();
      mockFs({
        sql: 'DROP INDEX "idx_memories_embedding";\nCREATE TABLE x();\n',
        drift: new Error('ENOENT'),
      });

      await createSafeMigration({ name: 'add_thing' });

      expect(textOf(warnSpy)).toContain('Could not load drift-ignore.json');
      expect(flowMocks.writeFileSync).toHaveBeenCalledWith(
        `${NEW_DIR}/migration.sql`,
        expect.stringContaining('-- REMOVED:')
      );
      expect(createPrismaClient).toHaveBeenCalled();
      expect(reconcileExecuteRaw).toHaveBeenCalledWith(
        expect.anything(),
        computeFileChecksum(writtenSql()),
        '20260101000000_new'
      );
    });

    it('removes nothing when the drift config has no ignorePatterns key', async () => {
      oneMigrationDir();
      mockFs({ sql: 'DROP INDEX "idx_custom";\n', drift: '{}' });

      await createSafeMigration({ name: 'add_thing' });

      expect(textOf(logSpy)).toContain('No dangerous patterns found');
      expect(flowMocks.writeFileSync).not.toHaveBeenCalled();
    });
  });

  describe('display', () => {
    it('prints the migration dir, removed lines, comments, blank lines and SQL', async () => {
      oneMigrationDir();
      mockFs({
        sql: '-- keep me\nDROP INDEX "idx_custom";\n\nCREATE TABLE x();\n',
        drift: JSON.stringify({
          ignorePatterns: [
            { pattern: 'DROP INDEX.*idx_custom', reason: 'custom reason', action: 'remove' },
          ],
        }),
      });

      await createSafeMigration({ name: 'add_thing' });

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(NEW_DIR));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('-- REMOVED:'));
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('-- keep me'));
      expect(logSpy).toHaveBeenCalledWith('');
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE x();'));
    });
  });
});
