import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, Events, GatewayIntentBits, type Message } from 'discord.js';
import { buildDiscordClientOptions } from '../../../services/bot-client/src/utils/discordClientOptions.js';
import { bootParity, loginAndReady, nextMessage, type ParityContext } from './instance.js';

describe('Machloket transport contract: gateway intents filtering', () => {
  let ctx: ParityContext;

  beforeAll(async () => {
    ctx = await bootParity();
  });

  afterAll(async () => {
    await ctx?.close();
  });

  // Discord delivers the guild message to a client without MessageContent, but with empty content.
  it('withholds guild message content from a client without GatewayIntentBits.MessageContent', async () => {
    const baseOptions = buildDiscordClientOptions(ctx.origin);
    expect(Array.isArray(baseOptions.intents)).toBe(true);
    const originalIntents = baseOptions.intents as GatewayIntentBits[];
    const intents = originalIntents.filter(i => i !== GatewayIntentBits.MessageContent);
    expect(intents.length).toBe(originalIntents.length - 1);

    const secondClient = new Client({
      ...baseOptions,
      intents,
    });
    try {
      await loginAndReady(secondClient, ctx.bot.token);
      const text = 'guild message without MessageContent intent';
      const predicate = (m: Message): boolean =>
        m.channelId === ctx.text.id && m.author.id === ctx.person.id;
      const got = nextMessage(secondClient, predicate);
      // Positive control: the full-intent client sees the posted text, so only the intent-less client lost it.
      const full = nextMessage(ctx.client, predicate);
      // Keep a failed positive control from leaving an unhandled rejection before it is asserted.
      full.catch(() => undefined);
      await ctx.http(`/v10/channels/${ctx.text.id}/messages`, ctx.person.token, 'POST', {
        content: text,
      });
      const m = await got;
      expect(m.content).toBe('');
      expect((await full).content).toBe(text);
    } finally {
      await secondClient.destroy();
    }
  });

  // Discord does not dispatch a person's DM to a client without the DirectMessages intent.
  it('withholds a person DM from a client without GatewayIntentBits.DirectMessages', async () => {
    const baseOptions = buildDiscordClientOptions(ctx.origin);
    expect(Array.isArray(baseOptions.intents)).toBe(true);
    const originalIntents = baseOptions.intents as GatewayIntentBits[];
    const intents = originalIntents.filter(i => i !== GatewayIntentBits.DirectMessages);
    expect(intents.length).toBe(originalIntents.length - 1);

    const secondClient = new Client({
      ...baseOptions,
      intents,
    });
    let onMessage: ((m: Message) => void) | undefined;
    try {
      await loginAndReady(secondClient, ctx.bot.token);
      const dm = await ctx.http<{ id: string }>(
        '/v10/users/@me/channels',
        ctx.person.token,
        'POST',
        {
          recipients: [ctx.client.user.id],
        }
      );
      const text = 'dm without DirectMessages intent';
      const predicate = (m: Message): boolean =>
        m.channelId === dm.id && m.author.id === ctx.person.id;
      const full = nextMessage(ctx.client, predicate);
      // The absence window opens before the POST and covers the whole delivery.
      const seen: Message[] = [];
      onMessage = (m: Message): void => {
        if (predicate(m)) {
          seen.push(m);
        }
      };
      secondClient.on(Events.MessageCreate, onMessage);
      await ctx.http(`/v10/channels/${dm.id}/messages`, ctx.person.token, 'POST', {
        content: text,
      });
      // Positive control: the full-intent client receives the DM.
      expect((await full).content).toBe(text);
      // The listener catches any delivery from the POST onward; the 3 s rejection is the quiet window after the positive control.
      await expect(nextMessage(secondClient, predicate, 3_000)).rejects.toThrow(
        'timeout 3000 ms: MessageCreate'
      );
      expect(seen).toEqual([]);
    } finally {
      if (onMessage !== undefined) {
        secondClient.off(Events.MessageCreate, onMessage);
      }
      await secondClient.destroy();
    }
  });
});
