import { describe, it, expect, vi } from 'vitest';
import { eligibleLinkPosterId, firstPosterWithAccess } from './linkPosterAccess.js';

function carrier(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { webhookId: null, author: { id: 'author-1', bot: false }, ...overrides };
}

describe('eligibleLinkPosterId', () => {
  it('returns the author id for a human-posted message', () => {
    expect(eligibleLinkPosterId(carrier() as never)).toBe('author-1');
  });

  it('returns null for a webhook-authored message', () => {
    expect(eligibleLinkPosterId(carrier({ webhookId: 'webhook-9' }) as never)).toBeNull();
  });

  it('returns null for a bot-authored message', () => {
    expect(
      eligibleLinkPosterId(carrier({ author: { id: 'author-1', bot: true } }) as never)
    ).toBeNull();
  });
});

describe('firstPosterWithAccess', () => {
  it('returns the first poster that can access and stops asking after it', async () => {
    const verify = vi
      .fn<(userId: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);

    const allowed = await firstPosterWithAccess(['p-1', 'p-2', 'p-3'], verify);

    expect(allowed).toBe('p-2');
    expect(verify).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenNthCalledWith(1, 'p-1');
    expect(verify).toHaveBeenNthCalledWith(2, 'p-2');
  });

  it('returns null when no poster can access', async () => {
    const verify = vi.fn<(userId: string) => Promise<boolean>>().mockResolvedValue(false);

    const allowed = await firstPosterWithAccess(['p-1', 'p-2'], verify);

    expect(allowed).toBeNull();
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('fails closed on an empty poster list without asking', async () => {
    const verify = vi.fn<(userId: string) => Promise<boolean>>();

    const allowed = await firstPosterWithAccess([], verify);

    expect(allowed).toBeNull();
    expect(verify).not.toHaveBeenCalled();
  });
});
