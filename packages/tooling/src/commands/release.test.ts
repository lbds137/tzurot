/**
 * Registration tests for `release:migration-preview` (dry-run-only wrapper
 * around `premigrate`).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cac } from 'cac';
import { registerReleaseCommands } from './release.js';
import { premigrate } from '../release/premigrate.js';

vi.mock('../release/premigrate.js', () => ({
  premigrate: vi.fn().mockResolvedValue(undefined),
}));

const mockPremigrate = vi.mocked(premigrate);

describe('release:migration-preview command', () => {
  let cli: ReturnType<typeof cac>;

  beforeEach(() => {
    cli = cac('test');
    registerReleaseCommands(cli);
    mockPremigrate.mockClear();
  });

  it('registers release:migration-preview with no options', () => {
    const cmd = cli.commands.find(command => command.name === 'release:migration-preview');
    expect(cmd).toBeDefined();
    expect(cmd?.options).toEqual([]);
  });

  it('calls premigrate with only { dryRun: true }', async () => {
    cli.parse(['node', 'test', 'release:migration-preview'], { run: false });
    await cli.runMatchedCommand();

    expect(mockPremigrate).toHaveBeenCalledTimes(1);
    expect(mockPremigrate).toHaveBeenCalledWith({ dryRun: true });
  });

  it.each([
    ['--force'],
    ['--no-dry-run'],
    ['--dry-run=false'],
    ['--env', 'prod'],
    ['--allow-destructive'],
    ['--allow-marked'],
    ['--allow-dev-pending'],
  ])('rejects unexpected flag %s without calling premigrate', async (...argv) => {
    cli.parse(['node', 'test', 'release:migration-preview', ...argv], { run: false });
    expect(() => cli.runMatchedCommand()).toThrow(/Unknown option/);
    expect(mockPremigrate).not.toHaveBeenCalled();
  });

  it('rejects unexpected option keys even if passed straight to the action handler', async () => {
    const cmd = cli.commands.find(command => command.name === 'release:migration-preview');
    expect(cmd?.commandAction).toBeTypeOf('function');

    await expect(cmd!.commandAction!({ force: true, '--': [] })).rejects.toThrow(
      /release:migration-preview accepts no options/
    );
    expect(mockPremigrate).not.toHaveBeenCalled();
  });
});
