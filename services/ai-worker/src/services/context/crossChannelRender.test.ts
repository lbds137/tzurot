import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';

const { mockWarn, mockInfo } = vi.hoisted(() => ({ mockWarn: vi.fn(), mockInfo: vi.fn() }));
vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({ info: mockInfo, warn: mockWarn, error: vi.fn(), debug: vi.fn() }),
}));

import { renderCrossChannelHistory, toCrossChannelEntries } from './crossChannelRender.js';

const RESPONDER = 'personality-resp';

function userEntry(id: string): StructuredHistoryEntry {
  return { role: MessageRole.User, content: `user ${id}`, discordMessageId: [id] };
}

function reply(content: string, extra: Partial<StructuredHistoryEntry> = {}) {
  return { role: MessageRole.Assistant, content, personalityId: RESPONDER, ...extra };
}

interface Group {
  channelEnvironment: string;
  messages: StructuredHistoryEntry[];
}

function twoGroups(): Group[] {
  return [
    { channelEnvironment: 'a', messages: [userEntry('a1'), reply('reply a1')] },
    { channelEnvironment: 'b', messages: [userEntry('b1'), reply('reply b1')] },
  ];
}

const summaries = new Map([
  ['a1', 'summary a1'],
  ['b1', 'summary b1'],
]);

describe('renderCrossChannelHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("'summarized' replaces every reply from the first one on, with no verbatim window", async () => {
    const result = await renderCrossChannelHistory(twoGroups(), {
      mode: 'summarized',
      responderPersonalityId: RESPONDER,
      fetchSummaries: vi.fn().mockResolvedValue(summaries),
    });

    expect(result.map(g => g.messages[1].content)).toEqual(['summary a1', 'summary b1']);
    expect(result.map(g => g.messages[1].renderedAs)).toEqual(['summary', 'summary']);
    expect(result.map(g => g.channelEnvironment)).toEqual(['a', 'b']);
    expect(result[0].messages[0].content).toBe('user a1');
    expect(mockInfo).toHaveBeenCalledWith(
      { mode: 'summarized', groups: 2, summarized: 2, fallbackVerbatim: 0 },
      'Cross-channel history rendered'
    );
  });

  it('makes one lookup covering the trigger ids of all groups', async () => {
    const fetchSummaries = vi.fn().mockResolvedValue(new Map());

    await renderCrossChannelHistory(twoGroups(), {
      mode: 'summarized',
      responderPersonalityId: RESPONDER,
      fetchSummaries,
    });

    expect(fetchSummaries).toHaveBeenCalledTimes(1);
    expect(fetchSummaries).toHaveBeenCalledWith(RESPONDER, ['a1', 'b1']);
  });

  it('leaves a reply with no usable summary word for word', async () => {
    const groups = twoGroups();

    const result = await renderCrossChannelHistory(groups, {
      mode: 'summarized',
      responderPersonalityId: RESPONDER,
      fetchSummaries: vi.fn().mockResolvedValue(new Map([['a1', 'summary a1']])),
    });

    expect(result[1].messages[1]).toBe(groups[1].messages[1]);
    expect(result[1].messages[1].content).toBe('reply b1');
  });

  it('never takes a trigger from another group', async () => {
    const groups: Group[] = [
      { channelEnvironment: 'a', messages: [userEntry('a1')] },
      { channelEnvironment: 'b', messages: [reply('opening reply')] },
      // Gives the lookup a trigger id, so it runs and returns the map.
      { channelEnvironment: 'c', messages: [userEntry('b1'), reply('reply b1')] },
    ];

    const result = await renderCrossChannelHistory(groups, {
      mode: 'summarized',
      responderPersonalityId: RESPONDER,
      fetchSummaries: vi.fn().mockResolvedValue(summaries),
    });

    expect(result[1].messages[0].content).toBe('opening reply');
  });

  it('drops forwarded flag, attachments and embeds with the replaced text and keeps reactions', async () => {
    const reactions = [{ emoji: '👍', reactors: [{ personaId: 'p', displayName: 'Vee' }] }];
    const groups: Group[] = [
      {
        channelEnvironment: 'a',
        messages: [
          userEntry('a1'),
          reply('reply a1', {
            isForwarded: true,
            messageMetadata: {
              reactions,
              embedsXml: ['<embed/>'],
              forwardedAttachmentLines: ['[image]'],
              imageDescriptions: [],
            },
          }),
        ],
      },
    ];

    const result = await renderCrossChannelHistory(groups, {
      mode: 'summarized',
      responderPersonalityId: RESPONDER,
      fetchSummaries: vi.fn().mockResolvedValue(summaries),
    });

    const rendered = result[0].messages[1];
    expect(rendered.isForwarded).toBeUndefined();
    expect(rendered.messageMetadata).toEqual({ reactions });
  });

  it('never mutates the input', async () => {
    const groups = twoGroups();
    const snapshot = structuredClone(groups);

    await renderCrossChannelHistory(groups, {
      mode: 'summarized',
      responderPersonalityId: RESPONDER,
      fetchSummaries: vi.fn().mockResolvedValue(summaries),
    });

    expect(groups).toEqual(snapshot);
  });

  it("'both' returns the input array itself without a lookup", async () => {
    const groups = twoGroups();
    const fetchSummaries = vi.fn();

    const result = await renderCrossChannelHistory(groups, {
      mode: 'both',
      responderPersonalityId: RESPONDER,
      fetchSummaries,
    });

    expect(result).toBe(groups);
    expect(fetchSummaries).not.toHaveBeenCalled();
  });

  it("'user-only' keeps user turns, drops emptied groups and looks nothing up", async () => {
    const groups: Group[] = [
      ...twoGroups(),
      { channelEnvironment: 'c', messages: [reply('only a reply')] },
    ];
    const fetchSummaries = vi.fn();

    const result = await renderCrossChannelHistory(groups, {
      mode: 'user-only',
      responderPersonalityId: RESPONDER,
      fetchSummaries,
    });

    expect(result.map(g => g.messages.map(m => m.content))).toEqual([['user a1'], ['user b1']]);
    expect(fetchSummaries).not.toHaveBeenCalled();
    expect(groups).toHaveLength(3);
    expect(groups[0].messages).toHaveLength(2);
  });

  it('returns the groups word for word when the lookup fails', async () => {
    const groups = twoGroups();

    const result = await renderCrossChannelHistory(groups, {
      mode: 'summarized',
      responderPersonalityId: RESPONDER,
      fetchSummaries: vi.fn().mockRejectedValue(new Error('db down')),
    });

    expect(result).toBe(groups);
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({ personalityId: RESPONDER }),
      'Cross-channel summary lookup failed; rendering history verbatim'
    );
  });
});

describe('toCrossChannelEntries', () => {
  it("takes each channel's environment from the map and falls back for an unknown channel", () => {
    const known = { type: 'dm' as const, channel: { id: 'c1', name: 'Known', type: 'dm' } };

    const entries = toCrossChannelEntries(
      [
        { channelId: 'c1', guildId: null, messages: [] },
        { channelId: 'c2', guildId: null, messages: [] },
      ],
      { c1: known }
    );

    expect(entries[0].channelEnvironment).toBe(known);
    expect(entries[1].channelEnvironment.channel.id).toBe('c2');
  });
});
