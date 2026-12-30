/**
 * Registration tests for the feedback command group.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cac } from 'cac';
import { UsageError } from '../utils/errors.js';

const mockRunFeedbackPostsCleanup = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../feedback/cleanup-posts.js', () => ({
  runFeedbackPostsCleanup: mockRunFeedbackPostsCleanup,
}));

import { registerFeedbackCommands } from './feedback.js';

describe('registerFeedbackCommands', () => {
  let cli: ReturnType<typeof cac>;

  beforeEach(() => {
    cli = cac('test');
    mockRunFeedbackPostsCleanup.mockClear();
  });

  it('registers feedback:cleanup-posts and defaults to dry-run on dev', async () => {
    registerFeedbackCommands(cli);

    expect(cli.commands.map(c => c.name)).toContain('feedback:cleanup-posts');

    cli.parse(['node', 'test', 'feedback:cleanup-posts'], { run: false });
    await cli.runMatchedCommand();

    expect(mockRunFeedbackPostsCleanup).toHaveBeenCalledWith({
      env: 'dev',
      apply: false,
      force: false,
    });
  });

  it('forwards --env, --apply, and --force to runFeedbackPostsCleanup', async () => {
    registerFeedbackCommands(cli);

    cli.parse(['node', 'test', 'feedback:cleanup-posts', '--env', 'prod', '--apply', '--force'], {
      run: false,
    });
    await cli.runMatchedCommand();

    expect(mockRunFeedbackPostsCleanup).toHaveBeenCalledWith({
      env: 'prod',
      apply: true,
      force: true,
    });
  });

  it('rejects passing both --dry-run and --apply with UsageError', async () => {
    registerFeedbackCommands(cli);

    cli.parse(['node', 'test', 'feedback:cleanup-posts', '--dry-run', '--apply'], { run: false });
    await expect(cli.runMatchedCommand()).rejects.toBeInstanceOf(UsageError);
    expect(mockRunFeedbackPostsCleanup).not.toHaveBeenCalled();
  });
});
