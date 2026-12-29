import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cac } from 'cac';

import { registerGuardCommands } from './guard.js';

vi.mock('../dev/check-build-scripts.js', () => ({
  checkBuildScripts: vi.fn(),
}));

vi.mock('../dev/check-lockfile-keys.js', () => ({
  checkLockfileKeys: vi.fn(),
}));

describe('guard build and lockfile commands', () => {
  let cli: ReturnType<typeof cac>;

  beforeEach(() => {
    vi.clearAllMocks();
    cli = cac('test');
    registerGuardCommands(cli);
  });

  it('invokes checkBuildScripts for guard:build-scripts', async () => {
    const { checkBuildScripts } = await import('../dev/check-build-scripts.js');

    cli.parse(['node', 'test', 'guard:build-scripts'], { run: false });
    await (cli.runMatchedCommand() as Promise<void>);

    expect(checkBuildScripts).toHaveBeenCalledTimes(1);
  });

  it('invokes checkLockfileKeys for guard:lockfile-keys', async () => {
    const { checkLockfileKeys } = await import('../dev/check-lockfile-keys.js');

    cli.parse(['node', 'test', 'guard:lockfile-keys'], { run: false });
    await (cli.runMatchedCommand() as Promise<void>);

    expect(checkLockfileKeys).toHaveBeenCalledTimes(1);
  });
});
