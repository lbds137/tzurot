import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cac } from 'cac';

// Mock the database functions
vi.mock('../db/check-migration-drift.js', () => ({
  checkMigrationDrift: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../db/fix-migration-drift.js', () => ({
  fixMigrationDrift: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../db/inspect-database.js', () => ({
  inspectDatabase: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../db/create-safe-migration.js', () => ({
  createSafeMigration: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../deployment/logs.js', () => ({
  fetchLogs: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../audits/audit-unified.js', () => ({
  auditUnified: vi.fn().mockReturnValue(true),
}));

vi.mock('../voice/audit-references.js', () => ({
  auditReferences: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../inspect/queue.js', () => ({
  inspectQueue: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../inspect/dlq.js', () => ({
  viewDlq: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../retention/purge.js', () => ({
  retentionPurge: vi.fn().mockResolvedValue(undefined),
}));

describe('command handlers', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
  });

  describe('db commands', () => {
    it('should call check-migration-drift handler', async () => {
      const { registerDbCommands } = await import('./db.js');
      const { checkMigrationDrift } = await import('../db/check-migration-drift.js');
      const cli = cac('test');
      registerDbCommands(cli);

      // Use cli.parse() - the proper way to test cac CLIs
      cli.parse(['node', 'test', 'db:check-drift'], { run: true });

      // Allow async handler to complete
      await vi.waitFor(() => {
        expect(checkMigrationDrift).toHaveBeenCalled();
      });
    });

    it('should call fix-migration-drift handler with args', async () => {
      const { registerDbCommands } = await import('./db.js');
      const { fixMigrationDrift } = await import('../db/fix-migration-drift.js');
      const cli = cac('test');
      registerDbCommands(cli);

      cli.parse(['node', 'test', 'db:fix-drift', 'migration1', 'migration2'], { run: true });

      await vi.waitFor(() => {
        expect(fixMigrationDrift).toHaveBeenCalledWith(
          ['migration1', 'migration2'],
          expect.objectContaining({})
        );
      });
    });

    it('should call inspect-database handler with options', async () => {
      const { registerDbCommands } = await import('./db.js');
      const { inspectDatabase } = await import('../db/inspect-database.js');
      const cli = cac('test');
      registerDbCommands(cli);

      cli.parse(['node', 'test', 'db:inspect', '--table', 'users', '--indexes'], { run: true });

      await vi.waitFor(() => {
        expect(inspectDatabase).toHaveBeenCalledWith(
          expect.objectContaining({ table: 'users', indexes: true })
        );
      });
    });

    it('should call create-safe-migration handler', async () => {
      const { registerDbCommands } = await import('./db.js');
      const { createSafeMigration } = await import('../db/create-safe-migration.js');
      const cli = cac('test');
      registerDbCommands(cli);

      cli.parse(['node', 'test', 'db:safe-migrate'], { run: true });

      await vi.waitFor(() => {
        expect(createSafeMigration).toHaveBeenCalled();
      });
    });
  });

  describe('deploy commands', () => {
    it('delivers a snowflake --job-id to fetchLogs digit-for-digit', async () => {
      // CAC/mri coerces all-digit values to Number, and a snowflake exceeds
      // 2^53: `--job-id 1536529216659792013` parses as ...792100, which still
      // LOOKS like a job id, so the dig greps for an id nobody ever logged and
      // reports a false-empty. Stringifying cac's value cannot recover the
      // digits, so deploy.ts reads argv directly. A small id (the previous
      // fixture) round-trips through Number unharmed and cannot catch this.
      const snowflake = '1536529216659792013';
      const { registerDeployCommands } = await import('./deploy.js');
      const { fetchLogs } = await import('../deployment/logs.js');
      const cli = cac('test');
      registerDeployCommands(cli);

      const priorArgv = process.argv;
      process.argv = ['node', 'test', 'logs', '--env', 'prod', '--job-id', snowflake];
      try {
        cli.parse(process.argv, { run: true });

        await vi.waitFor(() => {
          expect(fetchLogs).toHaveBeenCalledWith(expect.objectContaining({ jobId: snowflake }));
        });
      } finally {
        process.argv = priorArgv;
      }
    });

    it('delivers --request-id verbatim from argv', async () => {
      const requestId = 'f333a5db-1234-5678-9abc-def012345678';
      const { registerDeployCommands } = await import('./deploy.js');
      const { fetchLogs } = await import('../deployment/logs.js');
      const cli = cac('test');
      registerDeployCommands(cli);

      const priorArgv = process.argv;
      process.argv = ['node', 'test', 'logs', '--env', 'prod', '--request-id', requestId];
      try {
        cli.parse(process.argv, { run: true });

        await vi.waitFor(() => {
          expect(fetchLogs).toHaveBeenCalledWith(expect.objectContaining({ requestId }));
        });
      } finally {
        process.argv = priorArgv;
      }
    });
  });

  describe('retention commands', () => {
    it('delivers a single --exclude id verbatim, as a string', async () => {
      // --exclude takes a comma-separated list, and a list of ONE is a bare
      // all-digit value: cac number-coerces it, and parseExcludes then calls
      // .trim() on a number and throws. That is the only flag standing between
      // an account and a purge run, so it must never come from parsed options.
      const excluded = '900000000000000001';
      const { registerRetentionCommands } = await import('./retention.js');
      const { retentionPurge } = await import('../retention/purge.js');
      const cli = cac('test');
      registerRetentionCommands(cli);

      const priorArgv = process.argv;
      process.argv = ['node', 'test', 'retention:purge', '--dry-run', '--exclude', excluded];
      try {
        cli.parse(process.argv, { run: true });

        await vi.waitFor(() => {
          expect(retentionPurge).toHaveBeenCalledWith(
            expect.objectContaining({ exclude: excluded })
          );
        });
      } finally {
        process.argv = priorArgv;
      }
    });
  });

  describe('test commands', () => {
    it('should call auditUnified for test:audit command', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { auditUnified } = await import('../audits/audit-unified.js');
      const cli = cac('test');
      registerTestCommands(cli);

      cli.parse(['node', 'test', 'test:audit'], { run: true });

      await vi.waitFor(() => {
        expect(auditUnified).toHaveBeenCalledWith(expect.objectContaining({}));
      });
    });

    it('should call auditUnified with --category=services', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { auditUnified } = await import('../audits/audit-unified.js');
      const cli = cac('test');
      registerTestCommands(cli);

      cli.parse(['node', 'test', 'test:audit', '--category=services'], { run: true });

      await vi.waitFor(() => {
        expect(auditUnified).toHaveBeenCalledWith(
          expect.objectContaining({ category: 'services' })
        );
      });
    });

    it('should call auditUnified with --strict flag', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { auditUnified } = await import('../audits/audit-unified.js');
      const cli = cac('test');
      registerTestCommands(cli);

      cli.parse(['node', 'test', 'test:audit', '--strict'], { run: true });

      await vi.waitFor(() => {
        expect(auditUnified).toHaveBeenCalledWith(expect.objectContaining({ strict: true }));
      });
    });

    it('should call auditUnified with --update flag', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { auditUnified } = await import('../audits/audit-unified.js');
      const cli = cac('test');
      registerTestCommands(cli);

      cli.parse(['node', 'test', 'test:audit', '--update'], { run: true });

      await vi.waitFor(() => {
        expect(auditUnified).toHaveBeenCalledWith(expect.objectContaining({ update: true }));
      });
    });

    it('should call deprecated test:audit-contracts and delegate to auditUnified', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { auditUnified } = await import('../audits/audit-unified.js');
      const cli = cac('test');
      registerTestCommands(cli);

      cli.parse(['node', 'test', 'test:audit-contracts'], { run: true });

      await vi.waitFor(() => {
        expect(auditUnified).toHaveBeenCalledWith(
          expect.objectContaining({ category: 'contracts' })
        );
      });
    });

    it('should call deprecated test:audit-services and delegate to auditUnified', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { auditUnified } = await import('../audits/audit-unified.js');
      const cli = cac('test');
      registerTestCommands(cli);

      cli.parse(['node', 'test', 'test:audit-services'], { run: true });

      await vi.waitFor(() => {
        expect(auditUnified).toHaveBeenCalledWith(
          expect.objectContaining({ category: 'services' })
        );
      });
    });

    // test:mutation-scoped reads --base from process.argv (not cac's parsed
    // options) because mri coerces a digit-only ref to a Number — the same
    // seam gh:ci-gate's --sha crosses. Both tests mock ONLY the runner, so
    // the shared constants module's real DEFAULT_BASE stays load-bearing in
    // the assertions.
    async function importMutationScopedWithMockedRunner(): Promise<{
      runMutationScoped: ReturnType<typeof vi.fn>;
      DEFAULT_BASE: string;
    }> {
      vi.doMock('../mutation/mutation-scoped.js', async () => {
        const actual = await vi.importActual<typeof import('../mutation/mutation-scoped.js')>(
          '../mutation/mutation-scoped.js'
        );
        return { ...actual, runMutationScoped: vi.fn().mockReturnValue(true) };
      });
      const mod = await import('../mutation/mutation-scoped.js');
      const shared = await import('../mutation/mutation-scoped-shared.js');
      return {
        runMutationScoped: vi.mocked(mod.runMutationScoped) as unknown as ReturnType<typeof vi.fn>,
        DEFAULT_BASE: shared.DEFAULT_BASE,
      };
    }

    function withArgv(argv: string[], run: () => Promise<void>): Promise<void> {
      const priorArgv = process.argv;
      process.argv = argv;
      return run().finally(() => {
        process.argv = priorArgv;
      });
    }

    async function importMutationGateWithMockedRunner(): Promise<{
      runMutationGate: ReturnType<typeof vi.fn>;
      DEFAULT_BASE: string;
    }> {
      vi.doMock('../mutation/mutation-gate.js', async () => {
        const actual = await vi.importActual<typeof import('../mutation/mutation-gate.js')>(
          '../mutation/mutation-gate.js'
        );
        return { ...actual, runMutationGate: vi.fn() };
      });
      const mod = await import('../mutation/mutation-gate.js');
      const shared = await import('../mutation/mutation-scoped-shared.js');
      return {
        runMutationGate: vi.mocked(mod.runMutationGate) as unknown as ReturnType<typeof vi.fn>,
        DEFAULT_BASE: shared.DEFAULT_BASE,
      };
    }

    // vi.doMock registers per test; the unmock must also run when an expect
    // throws, or the runner mock leaks into later tests in this file.
    afterEach(() => {
      vi.doUnmock('../mutation/mutation-scoped.js');
      vi.doUnmock('../mutation/mutation-gate.js');
    });

    it('reads test:mutation-scoped --base from raw argv so an all-digit ref survives coercion', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { runMutationScoped } = await importMutationScopedWithMockedRunner();
      const cli = cac('test');
      registerTestCommands(cli);

      const digitRef = '12345678901234567890123';
      await withArgv(['node', 'test', 'test:mutation-scoped', '--base', digitRef], async () => {
        cli.parse(process.argv, { run: false });
        await (cli.runMatchedCommand() as Promise<void>);
      });

      // A regression reading cac's parsed options would pass 1.2345678901234568e+22 here.
      expect(runMutationScoped).toHaveBeenCalledWith({ base: digitRef });
    });

    it('defaults test:mutation-scoped --base to the module DEFAULT_BASE (single-sourced)', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { runMutationScoped, DEFAULT_BASE } = await importMutationScopedWithMockedRunner();
      expect(DEFAULT_BASE).toBe('origin/develop');
      const cli = cac('test');
      registerTestCommands(cli);

      await withArgv(['node', 'test', 'test:mutation-scoped'], async () => {
        cli.parse(process.argv, { run: false });
        await (cli.runMatchedCommand() as Promise<void>);
      });

      // Asserting against the IMPORTED constant (not a literal): if the command
      // regains its own hardcoded default that drifts from the module's, this reddens.
      expect(runMutationScoped).toHaveBeenCalledWith({ base: DEFAULT_BASE });
    });

    it('reads mutation:gate --base from raw argv so an all-digit ref survives coercion', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { runMutationGate } = await importMutationGateWithMockedRunner();
      const cli = cac('test');
      registerTestCommands(cli);

      const digitRef = '12345678901234567890123';
      await withArgv(['node', 'test', 'mutation:gate', '--base', digitRef], async () => {
        cli.parse(process.argv, { run: false });
        await (cli.runMatchedCommand() as Promise<void>);
      });

      expect(runMutationGate).toHaveBeenCalledWith({ base: digitRef });
    });

    it('defaults mutation:gate --base to the module DEFAULT_BASE (single-sourced)', async () => {
      const { registerTestCommands } = await import('./test.js');
      const { runMutationGate, DEFAULT_BASE } = await importMutationGateWithMockedRunner();
      expect(DEFAULT_BASE).toBe('origin/develop');
      const cli = cac('test');
      registerTestCommands(cli);

      await withArgv(['node', 'test', 'mutation:gate'], async () => {
        cli.parse(process.argv, { run: false });
        await (cli.runMatchedCommand() as Promise<void>);
      });

      expect(runMutationGate).toHaveBeenCalledWith({ base: DEFAULT_BASE });
    });
  });

  describe('voice commands', () => {
    it('should call audit-references handler with --env prod', async () => {
      const { registerVoiceCommands } = await import('./voice.js');
      const { auditReferences } = await import('../voice/audit-references.js');
      const cli = cac('test');
      registerVoiceCommands(cli);

      cli.parse(['node', 'test', 'voice-refs:audit', '--env', 'prod'], { run: true });

      await vi.waitFor(() => {
        expect(auditReferences).toHaveBeenCalledWith(expect.objectContaining({ env: 'prod' }));
      });
    });

    it('should call audit-references handler with --json flag', async () => {
      const { registerVoiceCommands } = await import('./voice.js');
      const { auditReferences } = await import('../voice/audit-references.js');
      const cli = cac('test');
      registerVoiceCommands(cli);

      cli.parse(['node', 'test', 'voice-refs:audit', '--json'], { run: true });

      await vi.waitFor(() => {
        expect(auditReferences).toHaveBeenCalledWith(expect.objectContaining({ json: true }));
      });
    });
  });

  describe('inspect commands', () => {
    it('passes queue: undefined when --queue is not given, so QUEUE_NAME resolution can fire', async () => {
      // Regression pin: a cac-level `{ default: 'ai-requests' }` on --queue
      // fills options.queue BEFORE the handler runs, silently clobbering the
      // handler's `options.queue ?? getRailwayQueueName(env)` fallback — the
      // hardcoded-literal bug the resolution exists to prevent.
      const { registerInspectCommands } = await import('./inspect.js');
      const { inspectQueue } = await import('../inspect/queue.js');
      const { viewDlq } = await import('../inspect/dlq.js');
      const cli = cac('test');
      registerInspectCommands(cli);

      cli.parse(['node', 'test', 'inspect:queue'], { run: true });
      await vi.waitFor(() => {
        expect(inspectQueue).toHaveBeenCalledWith(expect.objectContaining({ queue: undefined }));
      });

      cli.parse(['node', 'test', 'inspect:dlq'], { run: true });
      await vi.waitFor(() => {
        expect(viewDlq).toHaveBeenCalledWith(expect.objectContaining({ queue: undefined }));
      });
    });

    it('an explicit --queue still wins over resolution', async () => {
      const { registerInspectCommands } = await import('./inspect.js');
      const { inspectQueue } = await import('../inspect/queue.js');
      const cli = cac('test');
      registerInspectCommands(cli);

      cli.parse(['node', 'test', 'inspect:queue', '--queue', 'custom-queue'], { run: true });
      await vi.waitFor(() => {
        expect(inspectQueue).toHaveBeenCalledWith(
          expect.objectContaining({ queue: 'custom-queue' })
        );
      });
    });
  });
});
