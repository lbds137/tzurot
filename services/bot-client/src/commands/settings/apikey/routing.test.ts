/**
 * Tests for the /settings apikey routing subcommand
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import type { UserClient } from '@tzurot/clients';
import { handleRoutingKey } from './routing.js';
import type { DeferredCommandContext } from '../../../utils/commandContext/types.js';
import { makeOk, makeErr } from '../../../test/gatewayClientStubs.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

const stub = {
  setWalletKeyRouting: vi.fn(),
};

vi.mock('../../../utils/gatewayClients.js', () => ({
  clientsFor: vi.fn(() => ({ userClient: stub as unknown as UserClient })),
}));

describe('handleRoutingKey', () => {
  const mockEditReply = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    stub.setWalletKeyRouting.mockReset();
  });

  function createMockContext(open: boolean): DeferredCommandContext {
    const interaction = {
      user: { id: '123456789', username: 'testuser' },
      options: {
        getBoolean: (name: string) => (name === 'open' ? open : null),
      },
      editReply: mockEditReply,
    } as unknown as ChatInputCommandInteraction;

    return {
      interaction,
      user: interaction.user,
      editReply: mockEditReply,
    } as unknown as DeferredCommandContext;
  }

  it('open:true sends optOut true for the OpenRouter key and confirms open routing', async () => {
    stub.setWalletKeyRouting.mockResolvedValue(
      makeOk({ provider: AIProvider.OpenRouter, providerRoutingOptOut: true })
    );

    await handleRoutingKey(createMockContext(true));

    expect(stub.setWalletKeyRouting).toHaveBeenCalledWith('openrouter', { optOut: true });
    expect(mockEditReply).toHaveBeenCalledWith({
      content:
        '✅ Routing for your OpenRouter key is now **open**: your requests use your own OpenRouter account settings to pick hosts and decide data collection. Tzurot no longer pins hosts, blocks the forwarders that served broken output, or asks providers not to collect your data on these requests. Turn it back with `/settings apikey routing open:false`. Replacing your key resets this to pinned.',
    });
  });

  it('open:false sends optOut false and confirms pinned routing', async () => {
    stub.setWalletKeyRouting.mockResolvedValue(
      makeOk({ provider: AIProvider.OpenRouter, providerRoutingOptOut: false })
    );

    await handleRoutingKey(createMockContext(false));

    expect(stub.setWalletKeyRouting).toHaveBeenCalledWith('openrouter', { optOut: false });
    expect(mockEditReply).toHaveBeenCalledWith({
      content:
        '✅ Routing for your OpenRouter key is back to **pinned** (default): Tzurot picks the hosts and asks providers not to collect your data.',
    });
  });

  it('404 tells the user to add an OpenRouter key first', async () => {
    stub.setWalletKeyRouting.mockResolvedValue(makeErr(404, 'Not found'));

    await handleRoutingKey(createMockContext(true));

    expect(mockEditReply).toHaveBeenCalledWith({
      content: '❌ You have no OpenRouter key set. Add one with `/settings apikey set` first.',
    });
  });

  it('a non-404 gateway failure is classified, not confirmed', async () => {
    stub.setWalletKeyRouting.mockResolvedValue(makeErr(500, 'Internal error'));

    await handleRoutingKey(createMockContext(true));

    expect(mockEditReply).toHaveBeenCalledTimes(1);
    const reply = mockEditReply.mock.calls[0]?.[0] as { content: string };
    expect(reply.content).not.toContain('is now **open**');
    expect(reply.content).toContain('❌');
  });

  it('a thrown error is classified into an error reply', async () => {
    stub.setWalletKeyRouting.mockRejectedValue(new Error('Network error'));

    await handleRoutingKey(createMockContext(true));

    expect(mockEditReply).toHaveBeenCalledTimes(1);
    const reply = mockEditReply.mock.calls[0]?.[0] as { content: string };
    expect(reply.content).toContain('❌');
  });
});
