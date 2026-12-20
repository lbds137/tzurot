import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cac } from 'cac';
import { registerGoldensCommands } from './memory-goldens.js';

const mockMineConversationGoldens = vi.fn().mockResolvedValue(undefined);
const mockMineAttachmentGoldens = vi.fn().mockResolvedValue(undefined);

vi.mock('../memory/mine-conversation-goldens.js', () => ({
  mineConversationGoldens: (...args: unknown[]) => mockMineConversationGoldens(...args),
}));

vi.mock('../memory/mine-attachment-goldens.js', () => ({
  mineAttachmentGoldens: (...args: unknown[]) => mockMineAttachmentGoldens(...args),
}));

const OWNER = '278863839632818186';
const PERSONA_ID = '11111111-1111-4111-8111-111111111111';

describe('registerGoldensCommands', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.argv = originalArgv;
  });

  async function runCli(args: string[]): Promise<void> {
    process.argv = ['node', 'ops', ...args];
    const cli = cac('ops');
    registerGoldensCommands(cli);
    cli.parse(process.argv, { run: false });
    await cli.runMatchedCommand();
  }

  it('passes raw --owner snowflake to mineConversationGoldens without precision loss', async () => {
    await runCli([
      'memory:mine-conversation-goldens',
      '--env',
      'dev',
      '--owner',
      OWNER,
      '--persona-id',
      PERSONA_ID,
    ]);

    expect(mockMineConversationGoldens).toHaveBeenCalledWith(
      expect.objectContaining({
        env: 'dev',
        ownerDiscordId: OWNER,
        personaId: PERSONA_ID,
      })
    );
  });

  it('rejects missing --owner on memory:mine-conversation-goldens', async () => {
    await expect(
      runCli(['memory:mine-conversation-goldens', '--env', 'dev', '--persona-id', PERSONA_ID])
    ).rejects.toThrow(/--owner is required/);
    expect(mockMineConversationGoldens).not.toHaveBeenCalled();
  });

  it('passes raw --owner snowflake to mineAttachmentGoldens without precision loss', async () => {
    await runCli([
      'memory:mine-attachment-goldens',
      '--env',
      'dev',
      '--owner',
      OWNER,
      '--persona-id',
      PERSONA_ID,
    ]);

    expect(mockMineAttachmentGoldens).toHaveBeenCalledWith(
      expect.objectContaining({
        env: 'dev',
        ownerDiscordId: OWNER,
        personaId: PERSONA_ID,
      })
    );
  });

  it('rejects missing --owner on memory:mine-attachment-goldens', async () => {
    await expect(
      runCli(['memory:mine-attachment-goldens', '--env', 'dev', '--persona-id', PERSONA_ID])
    ).rejects.toThrow(/--owner is required/);
    expect(mockMineAttachmentGoldens).not.toHaveBeenCalled();
  });
});
