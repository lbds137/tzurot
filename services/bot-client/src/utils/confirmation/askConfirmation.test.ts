import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import type { ActionRowBuilder, ButtonBuilder, ButtonInteraction, EmbedBuilder } from 'discord.js';
import { askConfirmation, settleConfirmation } from './askConfirmation.js';

/** The message `send` receives: the confirmation embed and its button row. */
interface PostedMessage {
  embeds: EmbedBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

interface ClickStub {
  customId: string;
  user: { id: string };
  reply: Mock;
  update: Mock;
}

function makeClick(customId: string, userId = 'owner-1'): ClickStub {
  return {
    customId,
    user: { id: userId },
    reply: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
  };
}

/** The custom id the posted confirmation gave to `action`. */
function postedId(message: PostedMessage, action: 'confirm' | 'cancel'): string {
  const ids = message.components[0]
    .toJSON()
    .components.flatMap(component => ('custom_id' in component ? [component.custom_id] : []));
  const id = ids.find(candidate => candidate.split('::')[1] === action);
  if (id === undefined) {
    throw new Error(`no ${action} button in the posted row`);
  }
  return id;
}

function asButton(click: ClickStub): ButtonInteraction {
  return click as unknown as ButtonInteraction;
}

const BASE_OPTIONS = {
  title: 'Confirm?',
  description: 'Do the thing.',
  confirmLabel: 'Do it',
  userId: 'owner-1',
};

describe('askConfirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves confirmed when the owner clicks confirm, and does not ack the click itself', async () => {
    const click = makeClick('');
    const send = vi.fn(async (message: PostedMessage) => {
      click.customId = postedId(message, 'confirm');
      await settleConfirmation(asButton(click));
    });

    const outcome = await askConfirmation({ ...BASE_OPTIONS, send });

    expect(outcome).toEqual({ kind: 'confirmed', interaction: asButton(click) });
    expect(click.reply).not.toHaveBeenCalled();
    expect(click.update).not.toHaveBeenCalled();
  });

  it('resolves cancelled when the owner clicks cancel', async () => {
    const click = makeClick('');
    const send = vi.fn(async (message: PostedMessage) => {
      click.customId = postedId(message, 'cancel');
      await settleConfirmation(asButton(click));
    });

    const outcome = await askConfirmation({ ...BASE_OPTIONS, send });

    expect(outcome).toEqual({ kind: 'cancelled', interaction: asButton(click) });
  });

  it('resolves timeout when nobody clicks within the budget', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValue(undefined);

    const run = askConfirmation({ ...BASE_OPTIONS, send, timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(run).resolves.toEqual({ kind: 'timeout' });
  });

  it('keeps a click that lands while send is still pending', async () => {
    const click = makeClick('');
    const send = vi.fn(async (message: PostedMessage) => {
      click.customId = postedId(message, 'confirm');
      // The click arrives before send has resolved.
      await settleConfirmation(asButton(click));
    });

    const outcome = await askConfirmation({ ...BASE_OPTIONS, send });

    expect(outcome.kind).toBe('confirmed');
  });

  it('tells a second click on the same confirmation it is no longer active', async () => {
    const first = makeClick('');
    const second = makeClick('');
    const send = vi.fn(async (message: PostedMessage) => {
      const id = postedId(message, 'confirm');
      first.customId = id;
      second.customId = id;
      await settleConfirmation(asButton(first));
      await settleConfirmation(asButton(second));
    });

    const outcome = await askConfirmation({ ...BASE_OPTIONS, send });

    expect(outcome).toEqual({ kind: 'confirmed', interaction: asButton(first) });
    expect(first.reply).not.toHaveBeenCalled();
    expect(second.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('no longer active') })
    );
  });

  it('leaves nothing registered when send throws, so a later click is told it is no longer active', async () => {
    const click = makeClick('');
    const failure = new Error('send failed');
    const send = vi.fn(async (message: PostedMessage) => {
      click.customId = postedId(message, 'confirm');
      throw failure;
    });

    await expect(askConfirmation({ ...BASE_OPTIONS, send })).rejects.toBe(failure);

    const claimed = await settleConfirmation(asButton(click));
    expect(claimed).toBe(true);
    expect(click.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('no longer active') })
    );
  });

  it('refuses a click by another user and keeps the wait open for the owner', async () => {
    const owner = makeClick('');
    const stranger = makeClick('', 'stranger-9');
    const send = vi.fn(async (message: PostedMessage) => {
      const id = postedId(message, 'confirm');
      owner.customId = id;
      stranger.customId = id;
      await settleConfirmation(asButton(stranger));
    });

    const run = askConfirmation({ ...BASE_OPTIONS, send });
    // send has resolved by now, so the wait is open and the owner's click lands.
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    await settleConfirmation(asButton(owner));
    const outcome = await run;

    expect(stranger.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Only the person') })
    );
    expect(outcome).toEqual({ kind: 'confirmed', interaction: asButton(owner) });
    expect(owner.reply).not.toHaveBeenCalled();
  });

  it('returns false for a custom id of another family, without replying', async () => {
    const click = makeClick('memory-batch-delete::confirm::abc');

    const claimed = await settleConfirmation(asButton(click));

    expect(claimed).toBe(false);
    expect(click.reply).not.toHaveBeenCalled();
    expect(click.update).not.toHaveBeenCalled();
  });
});
