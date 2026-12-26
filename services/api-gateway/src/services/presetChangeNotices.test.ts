/**
 * Unit tests for preset-change notice detection, picker lookup, and recording.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { type Prisma } from '@tzurot/common-types/services/prisma';

const { mockWarn } = vi.hoisted(() => ({
  mockWarn: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
    }),
  };
});

import {
  PICKER_QUERY_LIMIT,
  detectPresetChange,
  findPresetPickerIds,
  recordPresetChange,
  type PresetChangeSnapshot,
} from './presetChangeNotices.js';

function createMockTx() {
  const userFindUnique = vi.fn().mockResolvedValue(null);
  const userFindMany = vi.fn().mockResolvedValue([]);
  const userPersonalityConfigFindMany = vi.fn().mockResolvedValue([]);
  const personalityDefaultConfigFindMany = vi.fn().mockResolvedValue([]);
  const personalityVisionDefaultConfigFindMany = vi.fn().mockResolvedValue([]);
  const presetChangeNoticeDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
  const presetChangeNoticeCreateMany = vi.fn().mockResolvedValue({ count: 0 });

  const tx = {
    user: {
      findUnique: userFindUnique,
      findMany: userFindMany,
    },
    userPersonalityConfig: {
      findMany: userPersonalityConfigFindMany,
    },
    personalityDefaultConfig: {
      findMany: personalityDefaultConfigFindMany,
    },
    personalityVisionDefaultConfig: {
      findMany: personalityVisionDefaultConfigFindMany,
    },
    presetChangeNotice: {
      deleteMany: presetChangeNoticeDeleteMany,
      createMany: presetChangeNoticeCreateMany,
    },
  };

  return {
    tx: tx as unknown as Prisma.TransactionClient,
    mocks: {
      userFindUnique,
      userFindMany,
      userPersonalityConfigFindMany,
      personalityDefaultConfigFindMany,
      personalityVisionDefaultConfigFindMany,
      presetChangeNoticeDeleteMany,
      presetChangeNoticeCreateMany,
    },
  };
}

describe('detectPresetChange', () => {
  const before: PresetChangeSnapshot = {
    model: 'anthropic/claude-sonnet-4',
    provider: 'openrouter',
    isGlobal: true,
  };

  it('returns unshared when isGlobal changes from true to false', () => {
    expect(detectPresetChange(before, { isGlobal: false })).toBe('unshared');
  });

  it('prefers unshared over a simultaneous model or provider change', () => {
    expect(
      detectPresetChange(before, {
        isGlobal: false,
        model: 'openai/gpt-4o',
        provider: 'zai-coding',
      })
    ).toBe('unshared');
  });

  it('returns null when sharing (isGlobal false to true) without model/provider changes', () => {
    expect(detectPresetChange({ ...before, isGlobal: false }, { isGlobal: true })).toBeNull();
  });

  it('returns updated when model changes (trimmed) or provider changes', () => {
    expect(detectPresetChange(before, { model: 'openai/gpt-4o' })).toBe('updated');
    expect(detectPresetChange(before, { provider: 'zai-coding' })).toBe('updated');
  });

  it('returns null for name-only edits', () => {
    expect(detectPresetChange(before, { name: 'Renamed' })).toBeNull();
  });

  it('returns null for description-only edits', () => {
    expect(detectPresetChange(before, { description: 'New desc' })).toBeNull();
  });

  it('returns null for advancedParameters-only edits', () => {
    expect(detectPresetChange(before, { advancedParameters: { temperature: 0.9 } })).toBeNull();
  });

  it('returns null for contextWindowTokens-only edits', () => {
    expect(detectPresetChange(before, { contextWindowTokens: 65536 })).toBeNull();
  });

  it('returns null when model, provider, or isGlobal are unchanged (trimmed for model)', () => {
    expect(detectPresetChange(before, { model: '  anthropic/claude-sonnet-4  ' })).toBeNull();
    expect(detectPresetChange(before, { provider: 'openrouter' })).toBeNull();
    expect(detectPresetChange(before, { isGlobal: true })).toBeNull();
  });
});

describe('findPresetPickerIds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('collects distinct user ids across all six pick surfaces', async () => {
    const { tx, mocks } = createMockTx();
    mocks.userFindMany
      .mockResolvedValueOnce([{ id: 'u-default-llm' }, { id: 'u-shared' }])
      .mockResolvedValueOnce([{ id: 'u-default-vision' }]);
    mocks.userPersonalityConfigFindMany
      .mockResolvedValueOnce([{ userId: 'u-pers-llm' }, { userId: 'u-shared' }])
      .mockResolvedValueOnce([{ userId: 'u-pers-vision' }]);
    mocks.personalityDefaultConfigFindMany.mockResolvedValueOnce([
      { personality: { ownerId: 'u-char-default' } },
    ]);
    mocks.personalityVisionDefaultConfigFindMany.mockResolvedValueOnce([
      { personality: { ownerId: 'u-char-vision-default' } },
    ]);

    const ids = await findPresetPickerIds(tx, 'cfg-1');

    expect(new Set(ids)).toEqual(
      new Set([
        'u-default-llm',
        'u-default-vision',
        'u-pers-llm',
        'u-pers-vision',
        'u-char-default',
        'u-char-vision-default',
        'u-shared',
      ])
    );
    expect(ids).toHaveLength(7);

    // Every query is bounded by PICKER_QUERY_LIMIT with a stable orderBy.
    expect(mocks.userFindMany).toHaveBeenNthCalledWith(1, {
      where: { defaultLlmConfigId: 'cfg-1' },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: PICKER_QUERY_LIMIT,
    });
    expect(mocks.userFindMany).toHaveBeenNthCalledWith(2, {
      where: { defaultVisionConfigId: 'cfg-1' },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: PICKER_QUERY_LIMIT,
    });
    expect(mocks.personalityVisionDefaultConfigFindMany).toHaveBeenCalledWith({
      where: { llmConfigId: 'cfg-1' },
      select: { personality: { select: { ownerId: true } } },
      orderBy: { personalityId: 'asc' },
      take: PICKER_QUERY_LIMIT,
    });
  });

  it('logs a warning when any surface returns exactly PICKER_QUERY_LIMIT rows', async () => {
    const { tx, mocks } = createMockTx();
    const fullBatch = Array.from({ length: PICKER_QUERY_LIMIT }, (_, i) => ({ id: `u-${i}` }));
    mocks.userFindMany.mockResolvedValueOnce(fullBatch).mockResolvedValueOnce([]);

    const ids = await findPresetPickerIds(tx, 'cfg-full');

    expect(ids).toHaveLength(PICKER_QUERY_LIMIT);
    expect(mockWarn).toHaveBeenCalledWith(
      { llmConfigId: 'cfg-full', surface: 'userDefaultLlm', count: PICKER_QUERY_LIMIT },
      expect.any(String)
    );
  });
});

describe('recordPresetChange', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('excludes the editor (even when editing someone else’s preset), replaces pending rows, and creates fresh ones', async () => {
    const { tx, mocks } = createMockTx();
    mocks.userFindUnique.mockResolvedValue({ id: 'u-admin-editor' });
    mocks.userFindMany
      .mockResolvedValueOnce([{ id: 'u-admin-editor' }, { id: 'u-owner' }, { id: 'u-picker' }])
      .mockResolvedValueOnce([]);

    await recordPresetChange(tx, {
      llmConfigId: 'cfg-1',
      presetName: 'Shared Preset',
      changeKind: 'updated',
      editorDiscordId: 'discord-admin',
    });

    expect(mocks.userFindUnique).toHaveBeenCalledWith({
      where: { discordId: 'discord-admin' },
      select: { id: true },
    });
    expect(mocks.presetChangeNoticeDeleteMany).toHaveBeenCalledWith({
      where: {
        userId: { in: ['u-owner', 'u-picker'] },
        llmConfigId: 'cfg-1',
        changeKind: 'updated',
      },
    });
    expect(mocks.presetChangeNoticeCreateMany).toHaveBeenCalledWith({
      data: [
        {
          userId: 'u-owner',
          llmConfigId: 'cfg-1',
          presetName: 'Shared Preset',
          changeKind: 'updated',
        },
        {
          userId: 'u-picker',
          llmConfigId: 'cfg-1',
          presetName: 'Shared Preset',
          changeKind: 'updated',
        },
      ],
    });
  });

  it('performs no writes when no non-editor pickers remain', async () => {
    const { tx, mocks } = createMockTx();
    mocks.userFindUnique.mockResolvedValue({ id: 'u-editor' });
    mocks.userFindMany.mockResolvedValueOnce([{ id: 'u-editor' }]).mockResolvedValueOnce([]);

    await recordPresetChange(tx, {
      llmConfigId: 'cfg-1',
      presetName: 'Solo',
      changeKind: 'unshared',
      editorDiscordId: 'discord-editor',
    });

    expect(mocks.presetChangeNoticeDeleteMany).not.toHaveBeenCalled();
    expect(mocks.presetChangeNoticeCreateMany).not.toHaveBeenCalled();
  });

  it('warns and excludes nobody when the editor user row is not found', async () => {
    const { tx, mocks } = createMockTx();
    mocks.userFindUnique.mockResolvedValue(null);
    mocks.userFindMany.mockResolvedValueOnce([{ id: 'u-picker' }]).mockResolvedValueOnce([]);

    await recordPresetChange(tx, {
      llmConfigId: 'cfg-1',
      presetName: 'Preset A',
      changeKind: 'updated',
      editorDiscordId: 'discord-missing',
    });

    expect(mockWarn).toHaveBeenCalledWith(
      { llmConfigId: 'cfg-1', editorDiscordId: 'discord-missing' },
      expect.any(String)
    );
    expect(mocks.presetChangeNoticeCreateMany).toHaveBeenCalledWith({
      data: [
        {
          userId: 'u-picker',
          llmConfigId: 'cfg-1',
          presetName: 'Preset A',
          changeKind: 'updated',
        },
      ],
    });
  });
});
