/**
 * Unit tests for llmConfigUsage
 *
 * Pins which query feeds which delete-usage flag. The Prisma double returns a
 * row only when the model and the exact `where` both match, so a wrong `where`
 * in the source turns a test red. The run against the real schema is
 * llmConfigUsage.component.test.ts.
 */

import { describe, it, expect, vi } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import {
  buildOccupiedSlotsMessage,
  buildUserOccupiedSlotsMessage,
  findOccupiedDefaultSlots,
  getLlmConfigDeleteUsage,
} from './llmConfigUsage.js';

const CONFIG_ID = 'config-under-test';
const USER_ID = 'requesting-user';

type ProbeModel =
  'user' | 'userPersonalityConfig' | 'personalityDefaultConfig' | 'personalityVisionDefaultConfig';

const PROBE_MODELS: ProbeModel[] = [
  'user',
  'userPersonalityConfig',
  'personalityDefaultConfig',
  'personalityVisionDefaultConfig',
];

const NONE = {
  ownDefaultChat: false,
  ownDefaultVision: false,
  ownCharacterChat: false,
  ownCharacterVision: false,
  characterChatDefault: false,
  characterVisionDefault: false,
  otherPeople: false,
};

/** A Prisma double whose findFirst finds a row only for this model and this exact where. */
function prismaWithRow(match?: { model: ProbeModel; where: unknown }): PrismaClient {
  const double: Record<string, { findFirst: ReturnType<typeof vi.fn> }> = {};
  for (const model of PROBE_MODELS) {
    double[model] = {
      findFirst: vi.fn(async (args: { where: unknown }) =>
        match !== undefined && match.model === model && isDeepStrictEqual(args.where, match.where)
          ? { id: 'row' }
          : null
      ),
    };
  }
  return double as unknown as PrismaClient;
}

describe('getLlmConfigDeleteUsage', () => {
  it('reports every flag false when nothing points at the config', async () => {
    const usage = await getLlmConfigDeleteUsage(prismaWithRow(), {
      configId: CONFIG_ID,
      userId: USER_ID,
      includeChatOverrides: true,
    });

    expect(usage).toEqual(NONE);
  });

  it.each([
    {
      label: 'own default chat',
      model: 'user' as const,
      where: { id: USER_ID, defaultLlmConfigId: CONFIG_ID },
      flag: 'ownDefaultChat',
    },
    {
      label: 'own default vision',
      model: 'user' as const,
      where: { id: USER_ID, defaultVisionConfigId: CONFIG_ID },
      flag: 'ownDefaultVision',
    },
    {
      label: "another user's default",
      model: 'user' as const,
      where: {
        id: { not: USER_ID },
        OR: [{ defaultLlmConfigId: CONFIG_ID }, { defaultVisionConfigId: CONFIG_ID }],
      },
      flag: 'otherPeople',
    },
    {
      label: 'own character vision',
      model: 'userPersonalityConfig' as const,
      where: { userId: USER_ID, visionConfigId: CONFIG_ID },
      flag: 'ownCharacterVision',
    },
    {
      label: "another user's character vision",
      model: 'userPersonalityConfig' as const,
      where: { userId: { not: USER_ID }, visionConfigId: CONFIG_ID },
      flag: 'otherPeople',
    },
    {
      label: 'character vision default',
      model: 'personalityVisionDefaultConfig' as const,
      where: { llmConfigId: CONFIG_ID },
      flag: 'characterVisionDefault',
    },
  ])('sets only $flag for $label', async ({ model, where, flag }) => {
    for (const includeChatOverrides of [false, true]) {
      const usage = await getLlmConfigDeleteUsage(prismaWithRow({ model, where }), {
        configId: CONFIG_ID,
        userId: USER_ID,
        includeChatOverrides,
      });

      expect(usage).toEqual({ ...NONE, [flag]: true });
    }
  });

  it.each([
    {
      label: 'own character chat',
      model: 'userPersonalityConfig' as const,
      where: { userId: USER_ID, llmConfigId: CONFIG_ID },
      flag: 'ownCharacterChat',
    },
    {
      label: "another user's character chat",
      model: 'userPersonalityConfig' as const,
      where: { userId: { not: USER_ID }, llmConfigId: CONFIG_ID },
      flag: 'otherPeople',
    },
    {
      label: 'character chat default',
      model: 'personalityDefaultConfig' as const,
      where: { llmConfigId: CONFIG_ID },
      flag: 'characterChatDefault',
    },
  ])('counts $label only when chat overrides are included', async ({ model, where, flag }) => {
    const without = await getLlmConfigDeleteUsage(prismaWithRow({ model, where }), {
      configId: CONFIG_ID,
      userId: USER_ID,
      includeChatOverrides: false,
    });
    const withOverrides = await getLlmConfigDeleteUsage(prismaWithRow({ model, where }), {
      configId: CONFIG_ID,
      userId: USER_ID,
      includeChatOverrides: true,
    });

    expect(without).toEqual(NONE);
    expect(withOverrides).toEqual({ ...NONE, [flag]: true });
  });
});

describe('findOccupiedDefaultSlots', () => {
  it('returns no slots when the settings row does not exist', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const prisma = { adminSettings: { findUnique } } as unknown as PrismaClient;

    const slots = await findOccupiedDefaultSlots(prisma, CONFIG_ID);

    expect(slots).toEqual([]);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ADMIN_SETTINGS_SINGLETON_ID } })
    );
  });

  it('names exactly the slots that point at the config', async () => {
    const findUnique = vi.fn().mockResolvedValue({
      globalDefaultLlmConfigId: CONFIG_ID,
      globalDefaultVisionConfigId: 'another-config',
      freeDefaultLlmConfigId: null,
      freeDefaultVisionConfigId: CONFIG_ID,
    });
    const prisma = { adminSettings: { findUnique } } as unknown as PrismaClient;

    const slots = await findOccupiedDefaultSlots(prisma, CONFIG_ID);

    expect(slots).toEqual(['global chat default', 'free-tier vision default']);
  });
});

describe('buildOccupiedSlotsMessage', () => {
  it('names the config and the slot, and says "that default" for one slot', () => {
    const message = buildOccupiedSlotsMessage(CONFIG_ID, ['global chat default']);

    expect(message).toContain(CONFIG_ID);
    expect(message).toContain('occupies: global chat default)');
    expect(message).toContain('Point that default at another config first.');
  });

  it('comma-joins two slots and says "those defaults"', () => {
    const message = buildOccupiedSlotsMessage(CONFIG_ID, [
      'global chat default',
      'free-tier vision default',
    ]);

    expect(message).toContain('occupies: global chat default, free-tier vision default)');
    expect(message).toContain('Point those defaults at another config first.');
  });
});

describe('buildUserOccupiedSlotsMessage', () => {
  it('names the slot, says "that default" for one slot, and carries no config id or count', () => {
    const message = buildUserOccupiedSlotsMessage(['global chat default']);

    expect(message).toContain('global chat default');
    expect(message).toContain('Point that default at another config first.');
    expect(message).not.toContain(CONFIG_ID);
    expect(message).not.toMatch(/\d/);
  });

  it('comma-joins two slots and says "those defaults"', () => {
    const message = buildUserOccupiedSlotsMessage([
      'global chat default',
      'free-tier vision default',
    ]);

    expect(message).toContain('global chat default, free-tier vision default');
    expect(message).toContain('Point those defaults at another config first.');
    expect(message).not.toContain(CONFIG_ID);
    expect(message).not.toMatch(/\d/);
  });
});
