/**
 * Emoji Legend Hydration Unit Tests
 *
 * `hydrateEmojiLegend` scans the prompt-visible window newest-first (live
 * turn, history newest→oldest, referenced messages), reads the distinct
 * custom-emoji refs' rows off the durable store, re-orders the rows back into
 * the refs' scan order, and fires the background describe trigger for the
 * refs the store has no row for — gated by the `emojiVisionEnabled` switch
 * and the presence of an API-key resolver.
 *
 * The module's neighbours are mocked at the module's own seams: the store,
 * the settings read, and the `describeEmojiRefsInBackground` trigger (the
 * ref-scan itself stays real, so ordering and distinctness run through the
 * real `extractEmojiRefs`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { StoredReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { AssetDescriptionRow } from '../multimodal/AssetDescriptionStore.js';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';
import { hydrateEmojiLegend, type EmojiLegendWindow } from './emojiLegendHydration.js';

const { mockLogger, settingsState, mockEmojiAssetStore, mockDescribeEmojiRefs } = vi.hoisted(
  () => ({
    mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    settingsState: {
      emojiVisionEnabled: true,
    },
    mockEmojiAssetStore: { getManyBySnowflakes: vi.fn() },
    mockDescribeEmojiRefs: vi.fn(),
  })
);

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

vi.mock('@tzurot/common-types/services/SystemSettingsService', () => ({
  getSystemSetting: (key: string) =>
    key in settingsState ? settingsState[key as keyof typeof settingsState] : undefined,
}));

vi.mock('../multimodal/AssetDescriptionStore.js', () => ({
  getAssetDescriptionStore: () => mockEmojiAssetStore,
}));

vi.mock('./emojiBackgroundDescribe.js', () => ({
  describeEmojiRefsInBackground: mockDescribeEmojiRefs,
}));

const EMOJI_LIVE = '123456789012345678';
const EMOJI_HISTORY_NEW = '133456789012345679';
const EMOJI_HISTORY_OLD = '143456789012345670';
const EMOJI_REFERENCED = '153456789012345671';
const EMOJI_COLD = '163456789012345672';
const REF_MESSAGE_ID = '993456789012345678';

const TEST_PERSONALITY: LoadedPersonality = {
  id: 'personality-123',
  name: 'TestBot',
  displayName: 'Test Bot',
  slug: 'testbot',
  ownerId: 'owner-uuid-test',
  systemPrompt: 'You are a helpful assistant.',
  model: 'anthropic/claude-sonnet-4',
  provider: 'openrouter',
  temperature: 0.7,
  maxTokens: 2000,
  contextWindowTokens: 8192,
  characterInfo: 'A helpful test personality',
  personalityTraits: 'Helpful, friendly',
  voiceEnabled: false,
};

/** The resolver seam, mocked the way ContextStep's legend tests mock it. */
const MOCK_RESOLVER = { resolveApiKey: vi.fn() } as never;

function legendRow(snowflake: string, description: string): AssetDescriptionRow {
  return {
    snowflake,
    kind: 'emoji',
    name: 'Shortcode',
    description,
    model: 'paid-model',
    tier: 2,
    createdAt: new Date(0),
  };
}

function historyEntry(content: string): StructuredHistoryEntry {
  return { role: 'user', content, createdAt: '2027-01-01T00:00:00Z' };
}

function referencedMessage(content: string): StoredReferencedMessage {
  return {
    discordMessageId: REF_MESSAGE_ID,
    authorUsername: 'someone',
    authorDisplayName: 'Someone',
    content,
    timestamp: '2027-01-01T00:00:00Z',
    locationContext: 'same-channel',
  };
}

function makeWindow(overrides: Partial<EmojiLegendWindow> = {}): EmojiLegendWindow {
  return {
    message: '',
    personality: TEST_PERSONALITY,
    jobId: 'job-1',
    historyEntries: [],
    referencedMessages: undefined,
    emojiDescribeApiKeyResolver: MOCK_RESOLVER,
    ...overrides,
  };
}

/** The ids the store mock received, from its single call. */
function storeCallIds(): string[] {
  expect(mockEmojiAssetStore.getManyBySnowflakes).toHaveBeenCalledTimes(1);
  return mockEmojiAssetStore.getManyBySnowflakes.mock.calls[0][0] as string[];
}

describe('hydrateEmojiLegend', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    settingsState.emojiVisionEnabled = true;
    mockEmojiAssetStore.getManyBySnowflakes.mockReset();
    mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([]);
    mockDescribeEmojiRefs.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('scans newest-first across live turn, history (reversed) and references, deduped, in one store call', async () => {
    const liveRow = legendRow(EMOJI_LIVE, 'live caption');
    const historyNewRow = legendRow(EMOJI_HISTORY_NEW, 'new history caption');
    const historyOldRow = legendRow(EMOJI_HISTORY_OLD, 'old history caption');
    const referencedRow = legendRow(EMOJI_REFERENCED, 'referenced caption');
    mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([
      liveRow,
      historyNewRow,
      historyOldRow,
      referencedRow,
    ]);

    const rows = await hydrateEmojiLegend(
      makeWindow({
        // Two refs on the live turn — the first is also repeated in history,
        // so distinctness must collapse it to one scan entry.
        message: `<:Live:${EMOJI_LIVE}> and <a:Again:${EMOJI_LIVE}>`,
        historyEntries: [
          historyEntry(`older <:Old:${EMOJI_HISTORY_OLD}> also <:Live:${EMOJI_LIVE}>`),
          historyEntry(`newer <:New:${EMOJI_HISTORY_NEW}>`),
        ],
        referencedMessages: [referencedMessage(`quoted <:Quoted:${EMOJI_REFERENCED}>`)],
      })
    );

    // One store read carrying every distinct ref id, newest-first.
    expect(storeCallIds()).toEqual([
      EMOJI_LIVE,
      EMOJI_HISTORY_NEW,
      EMOJI_HISTORY_OLD,
      EMOJI_REFERENCED,
    ]);
    // Returned rows are distinct per ref and follow the refs' order.
    expect(rows).toEqual([liveRow, historyNewRow, historyOldRow, referencedRow]);
  });

  it('returns rows in the refs’ order, not the store’s', async () => {
    const rowA = legendRow(EMOJI_LIVE, 'first scanned');
    const rowB = legendRow(EMOJI_HISTORY_NEW, 'second scanned');
    mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([rowB, rowA]);

    const rows = await hydrateEmojiLegend(
      makeWindow({
        historyEntries: [historyEntry(`<:First:${EMOJI_LIVE}><:Second:${EMOJI_HISTORY_NEW}>`)],
      })
    );

    expect(rows).toEqual([rowA, rowB]);
  });

  it('fires exactly one describe for the ref missing a row, leaving described refs out', async () => {
    const warmRow = legendRow(EMOJI_LIVE, 'already described');
    mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([warmRow]);

    const rows = await hydrateEmojiLegend(
      makeWindow({
        message: `<:Warm:${EMOJI_LIVE}> <a:Cold:${EMOJI_COLD}>`,
      })
    );

    expect(mockDescribeEmojiRefs).toHaveBeenCalledTimes(1);
    const [refs, deps] = mockDescribeEmojiRefs.mock.calls[0];
    expect(refs).toEqual([{ animated: true, name: 'Cold', id: EMOJI_COLD }]);
    expect(deps).toEqual({
      apiKeyResolver: MOCK_RESOLVER,
      personality: TEST_PERSONALITY,
      jobId: 'job-1',
    });
    expect(rows).toEqual([warmRow]);
  });

  it('kill switch off: zero describes, existing rows still returned', async () => {
    settingsState.emojiVisionEnabled = false;
    const keptRow = legendRow(EMOJI_LIVE, 'kept caption');
    mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([keptRow]);

    const rows = await hydrateEmojiLegend(
      makeWindow({
        message: `<:Warm:${EMOJI_LIVE}> <:Cold:${EMOJI_COLD}>`,
      })
    );

    expect(mockDescribeEmojiRefs).not.toHaveBeenCalled();
    expect(rows).toEqual([keptRow]);
  });

  it('no resolver: zero describes, existing rows still returned', async () => {
    const keptRow = legendRow(EMOJI_LIVE, 'kept caption');
    mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([keptRow]);

    const rows = await hydrateEmojiLegend(
      makeWindow({
        message: `<:Warm:${EMOJI_LIVE}> <:Cold:${EMOJI_COLD}>`,
        emojiDescribeApiKeyResolver: undefined,
      })
    );

    expect(mockDescribeEmojiRefs).not.toHaveBeenCalled();
    expect(rows).toEqual([keptRow]);
  });

  it('a rejecting store read degrades to no legend with no describe and no throw', async () => {
    mockEmojiAssetStore.getManyBySnowflakes.mockRejectedValue(new Error('database hiccup'));

    const rows = await hydrateEmojiLegend(
      makeWindow({
        message: `<:Warm:${EMOJI_LIVE}>`,
      })
    );

    expect(rows).toEqual([]);
    expect(mockDescribeEmojiRefs).not.toHaveBeenCalled();
  });

  it('a non-string message contributes no refs; history and references still scan', async () => {
    const historyRow = legendRow(EMOJI_HISTORY_NEW, 'history caption');
    const referencedRow = legendRow(EMOJI_REFERENCED, 'referenced caption');
    mockEmojiAssetStore.getManyBySnowflakes.mockResolvedValue([historyRow, referencedRow]);

    const rows = await hydrateEmojiLegend(
      makeWindow({
        // An object payload (e.g. an un-assembled attachment payload) carries
        // no text the ref scan can read.
        message: { markup: `<:Ghost:${EMOJI_LIVE}>` },
        historyEntries: [historyEntry(`newer <:New:${EMOJI_HISTORY_NEW}>`)],
        referencedMessages: [referencedMessage(`quoted <:Quoted:${EMOJI_REFERENCED}>`)],
      })
    );

    expect(storeCallIds()).toEqual([EMOJI_HISTORY_NEW, EMOJI_REFERENCED]);
    expect(rows).toEqual([historyRow, referencedRow]);
  });
});
