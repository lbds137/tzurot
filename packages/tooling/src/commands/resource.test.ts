import { afterEach, describe, expect, it, vi } from 'vitest';
import { cac } from 'cac';

import { UsageError } from '../utils/errors.js';
import {
  registerResourceCommands,
  renderResourceEnv,
  runResourceEnvCommand,
  shSingleQuote,
  type ResourceEnvInput,
} from './resource.js';

const GiB = 1024 ** 3;
const input = (env: Record<string, string> = {}): ResourceEnvInput => ({
  env,
  envFileValues: undefined,
  cpus: 8,
  memTotalBytes: Math.round(14.45 * GiB),
});

describe('renderResourceEnv', () => {
  it('sh output is eval-able: comment line then quoted exports', () => {
    const text = renderResourceEnv('sh', input());
    const lines = text.split('\n');
    expect(lines[0]).toBe(
      '# resource profile: low (auto: 14.5 GiB total memory) - turbo 1, vitest 2, heap 3072 MB, stryker 2'
    );
    expect(lines.slice(1).map(line => line.startsWith('export '))).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(text).toContain("export RESOURCE_PROFILE='low'");
    expect(text).toContain("export VITEST_MAX_WORKERS='2'");
    expect(text).toContain("export STRYKER_CONCURRENCY='2'");
    expect(text).toContain("export TURBO_CONCURRENCY='1'");
    expect(text).toContain("export NODE_OPTIONS='--max-old-space-size=3072'");
  });

  it('every non-comment sh line is a single-quoted export of an upper-case key', () => {
    // The hook evals this output verbatim; the regex pins only that every
    // non-comment line carries the single-quoted-export shape it evals — a
    // line with an interior unescaped quote would also match. Injection
    // safety comes from `shSingleQuote` at the value level (resource.ts),
    // outside this test's scope.
    const text = renderResourceEnv('sh', input());
    const exportLines = text.split('\n').filter(line => !line.startsWith('#'));
    expect(exportLines.length).toBeGreaterThan(0);
    for (const line of exportLines) {
      expect(line).toMatch(/^export [A-Z_]+='.*'$/);
    }
  });

  it('json output carries profile, trigger, knobs and env', () => {
    const parsed = JSON.parse(renderResourceEnv('json', input())) as Record<string, unknown>;
    expect(parsed.profile).toBe('low');
    expect(parsed.trigger).toBe('auto: 14.5 GiB total memory');
    expect(parsed.knobs).toEqual({
      turboConcurrency: 1,
      vitestMaxWorkers: 2,
      nodeHeapMb: 3072,
      strykerConcurrency: 2,
    });
    expect(parsed.env).toEqual({
      RESOURCE_PROFILE: 'low',
      VITEST_MAX_WORKERS: '2',
      TURBO_CONCURRENCY: '1',
      STRYKER_CONCURRENCY: '2',
      NODE_OPTIONS: '--max-old-space-size=3072',
    });
  });

  it('full profile exports the profile, vitest and stryker keys, with no turbo or heap key', () => {
    const text = renderResourceEnv('sh', input({ CI: 'true' }));
    expect(text).toContain("export RESOURCE_PROFILE='full'");
    expect(text).toContain("export VITEST_MAX_WORKERS='3'");
    expect(text).toContain("export STRYKER_CONCURRENCY='4'");
    expect(text).not.toContain('TURBO_CONCURRENCY');
    expect(text).not.toContain('NODE_OPTIONS');
  });
});

describe('shSingleQuote', () => {
  it('escapes single quotes the sh way', () => {
    expect(shSingleQuote("a'b")).toBe(`a'\\''b`);
  });
});

describe('runResourceEnvCommand', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs the rendered sh output', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    runResourceEnvCommand({}, input());
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain("export RESOURCE_PROFILE='low'");
  });

  it('rejects an unknown format naming the valid ones', () => {
    expect(() => runResourceEnvCommand({ format: 'yaml' }, input())).toThrow(UsageError);
    expect(() => runResourceEnvCommand({ format: 'yaml' }, input())).toThrow(/sh or json/);
  });

  it('builds the default input from the live process when none is injected', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    runResourceEnvCommand({ format: 'json' });
    const parsed = JSON.parse(log.mock.calls[0]?.[0] as string) as { profile: string };
    expect(['low', 'cloud', 'full']).toContain(parsed.profile);
  });

  it('registers resource:env so parsing it invokes the action', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const cli = cac('test');
    registerResourceCommands(cli);
    expect(cli.commands.some(command => command.name === 'resource:env')).toBe(true);
    cli.parse(['tsx', 'test', 'resource:env', '--format', 'json']);
    const parsed = JSON.parse(log.mock.calls[0]?.[0] as string) as { profile: string };
    expect(['low', 'cloud', 'full']).toContain(parsed.profile);
  });
});
