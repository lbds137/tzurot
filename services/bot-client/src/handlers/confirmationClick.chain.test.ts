/**
 * Seam test: a click on a confirmation that a running command is waiting for.
 *
 * The chain is real end to end: every `interactionCreate` listener runs in
 * order (the real `routeInteraction` into the real `CommandHandler`, then any
 * other listener on the same emitter), the real `handleBatchDelete` runs the
 * confirmation, and the real confirmation wait answers the click. Only the
 * gateway client, the personality resolution and the Discord network calls
 * stand in. The acknowledgement methods of one mock interaction flip its
 * `deferred`/`replied` flags only after an awaited tick, as discord.js does, so
 * two acknowledgements that race each other both observe "not yet acknowledged".
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { ButtonStyle } from 'discord.js';
import { routeInteraction, type InteractionRouterDeps } from './interactionRouter.js';
import { CommandHandler } from './CommandHandler.js';
import { handleBatchDelete } from '../commands/memory/batchDelete.js';
import { makeOk, asUserClient } from '../test/gatewayClientStubs.js';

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

const clientsForMock = vi.hoisted(() => vi.fn());
vi.mock('../utils/gatewayClients.js', () => ({
  clientsFor: clientsForMock,
}));

const mockResolvePersonalityId = vi.fn();
vi.mock('../commands/memory/autocomplete.js', () => ({
  resolvePersonalityId: (...args: unknown[]) => mockResolvePersonalityId(...args),
}));

const OWN_APPLICATION_ID = '1111111111111111111';
const CLICK_USER_ID = 'user-123';
const PREVIEW_TOKEN = 'preview_test0000test0001';

/** Yields to the event loop, so a flag flipped after it is set after every same-turn ack call. */
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** The button-only guard set: every other discord.js family guard answers false. */
const NON_BUTTON_GUARDS = [
  'isChatInputCommand',
  'isMessageContextMenuCommand',
  'isModalSubmit',
  'isAutocomplete',
  'isStringSelectMenu',
  'isUserSelectMenu',
  'isRoleSelectMenu',
  'isChannelSelectMenu',
  'isMentionableSelectMenu',
] as const;

interface ClickRecord {
  /** Every acknowledgement method called on this click, in call order. */
  acks: string[];
  /** The argument of each reply call, so the copy can be asserted. */
  replies: unknown[];
  interaction: Record<string, unknown>;
}

/** One shared mock button interaction: the acks it receives all see the same flags. */
function makeClick(customId: string): ClickRecord {
  let deferred = false;
  let replied = false;
  const record: ClickRecord = { acks: [], replies: [], interaction: {} };

  const reply = async (payload: unknown): Promise<void> => {
    record.acks.push('reply');
    record.replies.push(payload);
    await tick();
    replied = true;
  };
  const deferUpdate = async (): Promise<void> => {
    record.acks.push('deferUpdate');
    await tick();
    deferred = true;
  };
  const update = async (): Promise<void> => {
    record.acks.push('update');
    await tick();
    replied = true;
  };

  const guards = Object.fromEntries(NON_BUTTON_GUARDS.map(name => [name, () => false]));
  record.interaction = {
    ...guards,
    isButton: () => true,
    customId,
    applicationId: OWN_APPLICATION_ID,
    client: { application: { id: OWN_APPLICATION_ID } },
    user: { id: CLICK_USER_ID, username: 'testuser' },
    guildId: null,
    channelId: 'channel-1',
    channel: null,
    reply,
    deferUpdate,
    update,
    editReply: vi.fn().mockResolvedValue(undefined),
    get deferred(): boolean {
      return deferred;
    },
    get replied(): boolean {
      return replied;
    },
  };
  return record;
}

/** The custom id of the button in the sent confirmation row with the given style. */
function buttonIdWithStyle(payload: unknown, style: ButtonStyle): string {
  const sent = payload as {
    components: Array<{ toJSON(): { components: Array<{ custom_id: string; style: number }> } }>;
  };
  const button = sent.components[0].toJSON().components.find(c => c.style === style);
  if (button === undefined) {
    throw new Error(`no button with style ${style} in the sent confirmation`);
  }
  return button.custom_id;
}

/** Deliver one interaction to every `interactionCreate` listener, in registration order. */
async function deliver(client: EventEmitter, interaction: unknown): Promise<void> {
  const listeners = client.listeners('interactionCreate') as Array<
    (i: unknown) => Promise<void> | void
  >;
  for (const listener of listeners) {
    await listener(interaction);
  }
}

describe('a confirmation click, through the real interaction chain', () => {
  let client: EventEmitter;
  let stub: { batchDeletePreview: ReturnType<typeof vi.fn>; batchDelete: ReturnType<typeof vi.fn> };
  let context: Parameters<typeof handleBatchDelete>[0];
  let sentPayload: Promise<unknown>;
  let resolveSent: (payload: unknown) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new EventEmitter();

    stub = {
      batchDeletePreview: vi.fn().mockResolvedValue(
        makeOk({
          wouldDelete: 5,
          lockedWouldSkip: 1,
          personalityId: 'personality-uuid-123',
          personalityName: 'Lilith',
          timeframe: 'all',
          previewToken: PREVIEW_TOKEN,
        })
      ),
      batchDelete: vi.fn().mockResolvedValue(
        makeOk({
          deletedCount: 5,
          skippedLocked: 1,
          personalityId: 'personality-uuid-123',
          personalityName: 'Lilith',
          message: 'Deleted 5 memories. 1 locked memories were skipped.',
        })
      ),
    };
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });

    sentPayload = new Promise(resolve => {
      resolveSent = resolve;
    });

    // The stand-in message: its awaitMessageComponent is a second listener on
    // the same emitter. The fixed code never calls it; the unfixed code does.
    const awaitMessageComponent = (): Promise<unknown> =>
      new Promise(resolve => {
        client.on('interactionCreate', (interaction: { customId: string }) => {
          if (interaction.customId.length > 0) {
            resolve(interaction);
          }
        });
      });

    context = {
      user: { id: CLICK_USER_ID, username: 'testuser', globalName: 'testuser' },
      interaction: {
        user: { id: CLICK_USER_ID, username: 'testuser' },
        options: {
          getString: (name: string) => (name === 'character' ? 'lilith' : null),
        },
      },
      editReply: vi.fn(async (payload: unknown) => {
        if (
          typeof payload === 'object' &&
          payload !== null &&
          'components' in payload &&
          Array.isArray(payload.components) &&
          payload.components.length > 0
        ) {
          resolveSent(payload);
        }
        return { awaitMessageComponent };
      }),
    } as unknown as typeof context;

    const commandHandler = new CommandHandler();
    const deps = {
      services: {
        dmCacheWarmer: { warm: vi.fn() },
        denylistCache: {
          isBotDenied: vi.fn().mockReturnValue(false),
          isUserGuildDenied: vi.fn().mockReturnValue(false),
          isChannelDenied: vi.fn().mockReturnValue(false),
        },
        maintenanceFlag: { isActive: vi.fn().mockResolvedValue(false) },
      },
      commandHandler,
    } as unknown as InteractionRouterDeps;

    // The router listener is registered first, so it runs before any collector.
    client.on('interactionCreate', (interaction: unknown) =>
      routeInteraction(deps, interaction as never)
    );
  });

  it('a confirm click is acknowledged exactly once and the delete runs once', async () => {
    const run = handleBatchDelete(context);
    const payload = await sentPayload;
    await tick();

    const click = makeClick(buttonIdWithStyle(payload, ButtonStyle.Danger));
    await deliver(client, click.interaction);
    await run;

    expect(click.acks).toEqual(['deferUpdate']);
    expect(stub.batchDelete).toHaveBeenCalledTimes(1);
    expect(stub.batchDelete).toHaveBeenCalledWith({ previewToken: PREVIEW_TOKEN });
  });

  it('a cancel click is acknowledged exactly once and deletes nothing', async () => {
    const run = handleBatchDelete(context);
    const payload = await sentPayload;
    await tick();

    const click = makeClick(buttonIdWithStyle(payload, ButtonStyle.Secondary));
    await deliver(client, click.interaction);
    await run;

    expect(click.acks).toEqual(['update']);
    expect(stub.batchDelete).not.toHaveBeenCalled();
  });

  it('a second confirm click after the first was answered gets the no-longer-active reply and does not delete again', async () => {
    const run = handleBatchDelete(context);
    const payload = await sentPayload;
    await tick();
    const customId = buttonIdWithStyle(payload, ButtonStyle.Danger);

    await deliver(client, makeClick(customId).interaction);
    await run;

    const second = makeClick(customId);
    await deliver(client, second.interaction);

    expect(second.acks).toEqual(['reply']);
    expect(second.replies[0]).toEqual(
      expect.objectContaining({ content: expect.stringContaining('no longer active') })
    );
    expect(stub.batchDelete).toHaveBeenCalledTimes(1);
  });
});
