import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import type { ButtonInteraction } from 'discord.js';
import { confirmReplacement } from './importConfirmation.js';
import { settleConfirmation } from '../../utils/confirmation/askConfirmation.js';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  };
});

interface ClickStub {
  action: 'confirm' | 'cancel';
  customId: string;
  user: { id: string };
  reply: Mock;
  update: Mock;
}

function makeClick(action: 'confirm' | 'cancel', ackFails = false): ClickStub {
  return {
    action,
    customId: '',
    user: { id: 'owner-123' },
    reply: vi.fn().mockResolvedValue(undefined),
    update: ackFails
      ? vi.fn().mockRejectedValue(new Error('ack failed'))
      : vi.fn().mockResolvedValue(undefined),
  };
}

/**
 * Context whose editReply answers the confirmation with `click` (the posted
 * button the router would deliver), or leaves it unanswered when `click` is
 * undefined.
 */
function makeContext(click?: ClickStub): DeferredCommandContext {
  const editReply = vi.fn(async (payload: unknown) => {
    const components = (payload as { components?: unknown[] } | null)?.components;
    if (click !== undefined && Array.isArray(components) && components.length > 0) {
      const row = (components[0] as { toJSON(): { components: { custom_id: string }[] } }).toJSON();
      const posted = row.components.find(
        component => component.custom_id.split('::')[1] === click.action
      );
      click.customId = posted?.custom_id ?? '';
      await settleConfirmation(click as unknown as ButtonInteraction);
    }
    return undefined;
  });
  return { user: { id: 'owner-123' }, editReply } as unknown as DeferredCommandContext;
}

describe('confirmReplacement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns true when the owner confirms and the update is acknowledged', async () => {
    const click = makeClick('confirm');
    const context = makeContext(click);

    await expect(confirmReplacement(context, 'test-character', 'Stored Display')).resolves.toBe(
      true
    );
    expect(click.update).toHaveBeenCalledTimes(1);
  });

  it('returns false and shows the cancelled text when the owner cancels', async () => {
    const click = makeClick('cancel');
    const context = makeContext(click);

    await expect(confirmReplacement(context, 'test-character', 'Stored Display')).resolves.toBe(
      false
    );
    expect(click.update).toHaveBeenCalledWith({
      content: 'ℹ️ Import cancelled. Nothing was changed.',
      embeds: [],
      components: [],
    });
  });

  it('returns false and shows the timed-out text when nobody answers', async () => {
    vi.useFakeTimers();
    const context = makeContext(undefined);

    const run = confirmReplacement(context, 'test-character', 'Stored Display');
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(run).resolves.toBe(false);
    expect(context.editReply).toHaveBeenLastCalledWith({
      content: 'ℹ️ Import cancelled - confirmation timed out. Nothing was changed.',
      embeds: [],
      components: [],
    });
  });

  it('returns false and clears the confirmation when the confirm acknowledgement throws', async () => {
    const click = makeClick('confirm', true);
    const context = makeContext(click);

    await expect(confirmReplacement(context, 'test-character', 'Stored Display')).resolves.toBe(
      false
    );
    expect(context.editReply).toHaveBeenLastCalledWith({
      content: expect.any(String),
      embeds: [],
      components: [],
    });
  });
});
