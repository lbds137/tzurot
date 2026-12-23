/**
 * The Memory switches page through the real chain: `/character settings`, the
 * real routers, handlers and builders, with only the session store, Discord and
 * the gateway clients faked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ButtonStyle } from 'discord.js';
import type { EnvConfig } from '@tzurot/common-types/config/config';
import { asIsAdmin } from '@tzurot/common-types/utils/ownerMiddleware';
import { handleSettingsButton } from '../../utils/dashboard/settings/SettingsDashboardHandler.js';
import { createMemorySwitchUpdateHandler } from './characterMemorySwitchSettings.js';
import type { ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import type {
  GetSystemSettingsResponseSchema,
  SystemSettings,
} from '@tzurot/common-types/schemas/api/systemSettings';
import {
  handleSettings,
  handleCharacterSettingsButton,
  handleCharacterSettingsSelectMenu,
  getCharacterSettingsConfig,
} from './settings.js';
import { handleOverrides, handleCharacterOverridesButton } from './overrides.js';
import { buildSettingsCustomId } from '../../utils/dashboard/settings/types.js';

const OWNER_ID = 'user-owner';
const OTHER_ID = 'user-other';
const UUID = '765a9b5a-857f-5822-bc60-37cc8aada4ac';
const CONDENSED = 'characterCondensedMemories';
const RECAP = 'characterRecentDaysRecap';
const COULD_NOT_LOAD = "Couldn't load these. Run the command again.";

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@tzurot/common-types/utils/ownerMiddleware')>();
  return { ...actual, isBotOwner: (id: string) => id === 'user-owner' };
});

const userClient = {
  getPersonality: vi.fn(),
  resolvePersonalityCascade: vi.fn(),
  updatePersonalityConfigDefaults: vi.fn(),
  resolveCascade: vi.fn(),
  updatePersonalityOverrides: vi.fn(),
};

const ownerClient = {
  getSystemSettings: vi.fn(),
  updateCharacterMemorySwitches: vi.fn(),
};

vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: vi.fn(() => ({ userClient, ownerClient })),
}));

/** A session store that returns what was last stored. */
const sessions = new Map<string, unknown>();
const sessionManager = {
  set: vi.fn((options: { userId: string; entityType: string; data: unknown }) => {
    sessions.set(`${options.userId}:${options.entityType}`, structuredClone(options.data));
  }),
  get: vi.fn((userId: string, entityType: string) => {
    const data = sessions.get(`${userId}:${entityType}`);
    return data === undefined ? null : { data: structuredClone(data) };
  }),
  delete: vi.fn(),
};

vi.mock('../../utils/dashboard/SessionManager.js', () => ({
  getSessionManager: vi.fn(() => sessionManager),
  DashboardSessionManager: { getInstance: vi.fn(() => sessionManager) },
}));

const cascade: ResolvedConfigOverrides = {
  maxMessages: 50,
  maxAge: 7200,
  maxImages: 5,
  memoryScoreThreshold: 0.5,
  memoryLimit: 20,
  crossChannelHistoryEnabled: false,
  crossChannelMaxMessages: null,
  sameChannelRenderMode: 'both',
  sameChannelVerbatimExchanges: 10,
  shareLtmAcrossPersonalities: false,
  footerStyle: 'compact',
  voiceResponseMode: 'always',
  voiceTranscriptionEnabled: true,
  shareHistoryAcrossPersonalities: 'always',
  sources: {
    maxMessages: 'personality',
    maxAge: 'personality',
    maxImages: 'personality',
    memoryScoreThreshold: 'personality',
    memoryLimit: 'personality',
    crossChannelHistoryEnabled: 'personality',
    crossChannelMaxMessages: 'personality',
    sameChannelRenderMode: 'personality',
    sameChannelVerbatimExchanges: 'personality',
    shareLtmAcrossPersonalities: 'personality',
    footerStyle: 'hardcoded',
    voiceResponseMode: 'hardcoded',
    voiceTranscriptionEnabled: 'hardcoded',
    shareHistoryAcrossPersonalities: 'hardcoded',
  },
  parentValues: {
    maxMessages: 50,
    maxAge: null,
    maxImages: 10,
    memoryScoreThreshold: 0.5,
    memoryLimit: 20,
    crossChannelHistoryEnabled: false,
    crossChannelMaxMessages: null,
    sameChannelRenderMode: 'both',
    sameChannelVerbatimExchanges: 10,
    shareLtmAcrossPersonalities: false,
    footerStyle: 'compact',
    voiceResponseMode: 'always',
    voiceTranscriptionEnabled: true,
    shareHistoryAcrossPersonalities: 'always',
  },
};

function systemBag(settings: Partial<SystemSettings>): unknown {
  const data = {
    systemSettings: settings,
    updatedAt: '2000-01-01T00:00:00.000Z',
  } satisfies ReturnType<typeof GetSystemSettingsResponseSchema.parse>;
  return { ok: true, data };
}

interface RenderedEmbed {
  title?: string;
  description?: string;
  fields?: { name: string; value: string }[];
}

interface RenderedComponent {
  custom_id?: string;
  label?: string;
  style?: number;
  options?: { value: string; description?: string }[];
}

interface Payload {
  embeds: { toJSON: () => RenderedEmbed }[];
  components: { toJSON: () => { components: RenderedComponent[] } }[];
}

const embedOf = (payload: Payload): RenderedEmbed => payload.embeds[0].toJSON();

const componentsOf = (payload: Payload): RenderedComponent[] =>
  payload.components.flatMap(row => row.toJSON().components);

/** The custom ids of the buttons that set a value. */
const setButtons = (payload: Payload): RenderedComponent[] =>
  componentsOf(payload).filter(c => c.custom_id?.includes('::set::') === true);

const buttonLabelled = (payload: Payload, label: string): RenderedComponent | undefined =>
  componentsOf(payload).find(c => c.label === label);

const currentValue = (payload: Payload): string | undefined =>
  embedOf(payload).fields?.find(f => f.name === 'Current Value')?.value;

function makeInteraction(userId: string, customId: string, values: string[] = []) {
  return {
    customId,
    values,
    user: { id: userId, username: 'someone' },
    deferred: false,
    replied: false,
    channelId: 'channel-1',
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
  };
}

type FakeInteraction = ReturnType<typeof makeInteraction>;

const rendered = (interaction: FakeInteraction): Payload =>
  interaction.editReply.mock.calls.at(-1)?.[0] as Payload;

async function press(
  userId: string,
  action: 'set' | 'reset-confirm',
  extra: string
): Promise<FakeInteraction> {
  const interaction = makeInteraction(
    userId,
    buildSettingsCustomId('character-settings', action, UUID, extra)
  );
  await handleCharacterSettingsButton(interaction as never);
  return interaction;
}

/** Choose an entry from a select menu of the dashboard. */
async function choose(userId: string, action: 'jump' | 'select', value: string): Promise<Payload> {
  const interaction = makeInteraction(
    userId,
    buildSettingsCustomId('character-settings', action, UUID),
    [value]
  );
  await handleCharacterSettingsSelectMenu(interaction as never);
  return rendered(interaction);
}

function commandContext(userId: string) {
  const editReply = vi.fn().mockResolvedValue({ id: 'message-1' });
  return {
    interaction: {
      options: { getString: vi.fn().mockReturnValue('aurora') },
      channelId: 'channel-1',
      deferred: true,
      replied: false,
      editReply,
      client: { user: { username: 'TestBot' } },
    },
    user: { id: userId, username: 'someone' },
    editReply,
  };
}

async function open(userId: string): Promise<Payload> {
  const context = commandContext(userId);
  await handleSettings(context as never, {} as EnvConfig);
  return context.editReply.mock.calls.at(-1)?.[0] as Payload;
}

const pageIds = (landing: Payload): string[] =>
  componentsOf(landing).flatMap(c => c.options?.map(o => o.value) ?? []);

/** Open, go to the Memory switches page, and drill into one switch. */
async function drillInto(settingId: string): Promise<Payload> {
  await open(OWNER_ID);
  await choose(OWNER_ID, 'jump', 'memory-switches');
  return choose(OWNER_ID, 'select', settingId);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  sessions.clear();
  userClient.getPersonality.mockResolvedValue({
    ok: true,
    data: { personality: { id: UUID, name: 'Aurora', slug: 'aurora', ownerId: OTHER_ID } },
  });
  userClient.resolvePersonalityCascade.mockResolvedValue({ ok: true, data: cascade });
  userClient.resolveCascade.mockResolvedValue({ ok: true, data: cascade });
  userClient.updatePersonalityConfigDefaults.mockResolvedValue({ ok: true });
  ownerClient.getSystemSettings.mockResolvedValue(systemBag({}));
  ownerClient.updateCharacterMemorySwitches.mockResolvedValue(
    systemBag({ characterMemorySwitches: { [UUID]: { condensed: 'on' } } })
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('who sees the Memory switches page', () => {
  it('lists it last for the bot owner, with its note and the owner description', async () => {
    const landing = await open(OWNER_ID);
    expect(pageIds(landing).at(-1)).toBe('memory-switches');
    expect(embedOf(landing).description).toContain(
      "This character's defaults. On a character someone else made, you can only change the Memory switches page."
    );

    const page = await choose(OWNER_ID, 'jump', 'memory-switches');
    expect(embedOf(page).title).toContain('Memory switches');
    expect(embedOf(page).description).toContain(
      "Only you can see this page. It changes how this character's memories are shown to it, for everyone who talks to it."
    );
  });

  it('drops the override line on the switches page only, whose note states its scope', async () => {
    const landing = await open(OWNER_ID);
    expect(embedOf(landing).description).toContain('override these');

    const page = await choose(OWNER_ID, 'jump', 'memory-switches');
    expect(embedOf(page).description).not.toContain('override these');

    const other = await choose(OWNER_ID, 'jump', 'history');
    expect(embedOf(other).description).toContain('override these');
  });

  it('is absent for anyone else, who also triggers no settings read', async () => {
    const landing = await open(OTHER_ID);

    expect(pageIds(landing)).toContain('history');
    expect(pageIds(landing)).not.toContain('memory-switches');
    expect(embedOf(landing).description).not.toContain('Memory switches');

    // A forged jump goes through the router, which builds its own config per viewer
    const forced = await choose(OTHER_ID, 'jump', 'memory-switches');
    expect(embedOf(forced).title).not.toContain('Memory switches');
    expect(ownerClient.getSystemSettings).not.toHaveBeenCalled();
  });

  it('refuses a forged press from someone else', async () => {
    await open(OTHER_ID);

    const interaction = await press(OTHER_ID, 'set', `${CONDENSED}:on`);

    expect(ownerClient.updateCharacterMemorySwitches).not.toHaveBeenCalled();
    expect(userClient.updatePersonalityConfigDefaults).not.toHaveBeenCalled();
    // The router gives this presser the config without the switches
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Unknown setting.' })
    );
  });

  it('refuses the save for someone else even under the owner config', async () => {
    await open(OTHER_ID);
    const interaction = makeInteraction(
      OTHER_ID,
      buildSettingsCustomId('character-settings', 'set', UUID, `${CONDENSED}:on`)
    );

    await handleSettingsButton(
      interaction as never,
      getCharacterSettingsConfig(asIsAdmin(true)),
      createMemorySwitchUpdateHandler(UUID)
    );

    expect(ownerClient.updateCharacterMemorySwitches).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Failed to update: Unknown setting' })
    );
  });

  it('/character overrides reads no system settings', async () => {
    const context = commandContext(OWNER_ID);
    await handleOverrides(context as never, {} as EnvConfig);
    await handleCharacterOverridesButton(
      makeInteraction(
        OWNER_ID,
        buildSettingsCustomId('character-overrides', 'index', UUID)
      ) as never
    );

    expect(userClient.resolveCascade).toHaveBeenCalled();
    expect(ownerClient.getSystemSettings).not.toHaveBeenCalled();
  });
});

describe('saving a switch', () => {
  it('sends only the pressed switch and re-renders as that choice', async () => {
    const before = await drillInto(CONDENSED);
    expect(currentValue(before)).toBe('**🔄 Automatic**');
    expect(buttonLabelled(before, 'Automatic')?.style).toBe(ButtonStyle.Success);

    const interaction = await press(OWNER_ID, 'set', `${CONDENSED}:on`);

    expect(ownerClient.updateCharacterMemorySwitches.mock.calls).toStrictEqual([
      [{ personalityId: UUID, condensed: 'on' }],
    ]);
    expect(userClient.updatePersonalityConfigDefaults).not.toHaveBeenCalled();
    expect(currentValue(rendered(interaction))).toBe('**✅ Always on**');
    expect(buttonLabelled(rendered(interaction), 'Always on')?.style).toBe(ButtonStyle.Success);
    expect(buttonLabelled(rendered(interaction), 'Automatic')?.style).not.toBe(ButtonStyle.Success);
  });

  it('sends only the recap key for the recap switch', async () => {
    await drillInto(RECAP);

    await press(OWNER_ID, 'set', `${RECAP}:off`);

    expect(ownerClient.updateCharacterMemorySwitches.mock.calls).toStrictEqual([
      [{ personalityId: UUID, recap: 'off' }],
    ]);
  });

  it("reads the saved character's list entry by slug", async () => {
    await drillInto(CONDENSED);
    ownerClient.updateCharacterMemorySwitches.mockResolvedValue(
      systemBag({ archiveSplitRenderPersonalities: ['aurora'] })
    );

    const interaction = await press(OWNER_ID, 'set', `${CONDENSED}:automatic`);

    expect(embedOf(rendered(interaction)).fields).toContainEqual(
      expect.objectContaining({
        name: 'Who decided',
        value: "On right now, from the bot's list.",
      })
    );
  });

  it('asks for a fresh command when the session has no slug', async () => {
    await drillInto(CONDENSED);
    const key = `${OWNER_ID}:character-settings`;
    sessions.set(key, { ...(sessions.get(key) as object), entitySlug: undefined });

    const interaction = await press(OWNER_ID, 'set', `${CONDENSED}:on`);

    expect(ownerClient.updateCharacterMemorySwitches).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Failed to update: This menu is out of date. Run the command again.',
      })
    );
  });

  it('rejects a value that is not one of the choices', async () => {
    await drillInto(CONDENSED);

    await press(OWNER_ID, 'set', `${CONDENSED}:sometimes`);

    expect(ownerClient.updateCharacterMemorySwitches).not.toHaveBeenCalled();
  });

  it('reports a gateway failure', async () => {
    await drillInto(CONDENSED);
    ownerClient.updateCharacterMemorySwitches.mockResolvedValue({ ok: false, error: 'nope' });

    const interaction = await press(OWNER_ID, 'set', `${CONDENSED}:on`);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Failed to update: nope' })
    );
  });
});

describe('switch values and cascade saves share one session', () => {
  it('keeps a saved switch through a later cascade save', async () => {
    await drillInto(CONDENSED);
    await press(OWNER_ID, 'set', `${CONDENSED}:on`);
    await press(OWNER_ID, 'set', 'shareLtmAcrossPersonalities:false');
    expect(userClient.updatePersonalityConfigDefaults).toHaveBeenCalledTimes(1);

    await choose(OWNER_ID, 'jump', 'memory-switches');
    const view = await choose(OWNER_ID, 'select', CONDENSED);

    expect(currentValue(view)).toBe('**✅ Always on**');
  });

  it('keeps cascade values through a later switch save', async () => {
    await open(OWNER_ID);
    await press(OWNER_ID, 'set', 'shareLtmAcrossPersonalities:false');
    await press(OWNER_ID, 'set', `${CONDENSED}:on`);

    await choose(OWNER_ID, 'jump', 'history');
    const view = await choose(OWNER_ID, 'select', 'maxMessages');

    expect(currentValue(view)).toContain('50');
  });

  it.each(['page:ltm', 'all'])(
    'Reset (%s) keeps the switch values and sends no switch id',
    async scope => {
      await drillInto(CONDENSED);
      await press(OWNER_ID, 'set', `${CONDENSED}:on`);

      await press(OWNER_ID, 'reset-confirm', scope);

      expect(userClient.updatePersonalityConfigDefaults).toHaveBeenCalledTimes(1);
      const body = userClient.updatePersonalityConfigDefaults.mock.calls[0][1] as object;
      expect(Object.keys(body)).toContain('shareLtmAcrossPersonalities');
      expect(Object.keys(body)).not.toContain(CONDENSED);
      expect(Object.keys(body)).not.toContain(RECAP);
      await choose(OWNER_ID, 'jump', 'memory-switches');
      const view = await choose(OWNER_ID, 'select', CONDENSED);
      expect(currentValue(view)).toBe('**✅ Always on**');
    }
  );
});

describe('when the switch state cannot be read', () => {
  it.each([
    ['a failed result', () => Promise.resolve({ ok: false, error: 'down' })],
    ['a thrown error', () => Promise.reject(new Error('boom'))],
  ])('%s still opens, says so, and offers no choices', async (_name, read) => {
    ownerClient.getSystemSettings.mockImplementation(read);

    const view = await drillInto(CONDENSED);

    expect(currentValue(view)).toBe(`**${COULD_NOT_LOAD}**`);
    expect(setButtons(view)).toHaveLength(0);

    const page = await choose(OWNER_ID, 'jump', 'memory-switches');
    expect(embedOf(page).fields?.map(f => f.value)).toStrictEqual([
      `**${COULD_NOT_LOAD}**`,
      `**${COULD_NOT_LOAD}**`,
    ]);

    await choose(OWNER_ID, 'jump', 'history');
    const other = await choose(OWNER_ID, 'select', 'maxMessages');
    expect(currentValue(other)).toContain('50');
  });
});
