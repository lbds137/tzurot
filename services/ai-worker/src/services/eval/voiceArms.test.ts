/**
 * Arm-construction pins for the voice-consistency harness. The load-bearing
 * property is the PAIRED design: every arm consumes byte-identical content
 * inputs — only arrangement differs. If cross-arm invariance breaks, the
 * comparison stops being an experiment about assembly.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { createMockPersonality } from '../../test/mocks/fixtures/personality.js';
import { PLATFORM_CONSTRAINTS, OUTPUT_CONSTRAINTS } from '../prompt/HardcodedConstraints.js';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';
import type { ConversationContext, ParticipantInfo } from '../ConversationalRAGTypes.js';
import {
  ARM_IDS,
  buildArmMessages,
  describeEnrichmentStatus,
  fetchVoiceEnrichments,
  moveOutputConstraintsToTail,
  type ProbeInputs,
  type VoiceEnrichmentDataSource,
} from './voiceArms.js';

const FIXED_DATE = new Date('2026-07-15T12:00:00Z');
const HISTORY = '<message from="Vee" role="user" t="2026-07-14">the rooftop plan</message>';
const MEMORY_TEXT = 'Vee mentioned a rooftop garden.';
const USER_TURN = 'so what should we plant first?';
const REFERENCES = '<contextual_references>\n<ref>the seed catalog</ref>\n</contextual_references>';

function buildInputs(): ProbeInputs {
  const context: ConversationContext = {
    userId: 'user-1',
    channelId: 'chan-1',
    activePersonaName: 'Vee',
    activePersonaId: 'persona-1',
    userTimezone: 'UTC',
  };
  const participantPersonas = new Map<string, ParticipantInfo>([
    [
      'persona-1',
      { personaName: 'Vee', content: 'A curious engineer', isActive: true, personaId: 'persona-1' },
    ],
  ]);
  return {
    personality: createMockPersonality({ systemPrompt: '<rules>Stay wry with {user}.</rules>' }),
    context,
    participantPersonas,
    serializedHistory: HISTORY,
    relevantMemories: [
      { pageContent: MEMORY_TEXT, metadata: { createdAt: '2026-07-01T10:00:00Z' } },
    ],
    facts: [{ statement: '{user} keeps bees.' }],
    referencedMessagesFormatted: REFERENCES,
    userMessage: USER_TURN,
  };
}

describe('voice arms', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_DATE);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cross-arm input invariance: every arm carries the same history, memory, and user-turn bytes', () => {
    const inputs = buildInputs();
    for (const arm of ARM_IDS) {
      const { system, human } = buildArmMessages(arm, inputs);
      const combined = `${system}\n${human}`;
      expect(combined, `arm ${arm} lost the chat log`).toContain(HISTORY);
      expect(combined, `arm ${arm} lost the memory text`).toContain(MEMORY_TEXT);
      expect(combined, `arm ${arm} lost the user turn`).toContain(USER_TURN);
      expect(combined, `arm ${arm} lost the references`).toContain('the seed catalog');
    }
  });

  it('arm A: single-container system with volatiles inside and protocol/output on the recency tail', () => {
    const { system } = buildArmMessages('A', buildInputs());
    // Closing forms for the two tags OUTPUT_CONSTRAINTS names in its
    // scaffolding-ban rule: their opening tags sit in every system message as
    // static ban text, so asserting on those would pass without arm A ever
    // rendering the blocks. The closers come only from the rendered blocks.
    for (const tag of [
      '</context>',
      '<participants>',
      '<memory_archive',
      '</contextual_references>',
    ]) {
      expect(system).toContain(tag);
    }
    const chatLog = system.indexOf('<chat_log>');
    expect(system.indexOf('<protocol>')).toBeGreaterThan(chatLog);
    expect(system.indexOf('<output_constraints>')).toBeGreaterThan(system.indexOf('<protocol>'));
  });

  it('arm A: references double-render (system section AND human append) — the old waste, preserved deliberately', () => {
    const { system, human } = buildArmMessages('A', buildInputs());
    expect(system).toContain('the seed catalog');
    expect(human).toContain('the seed catalog');
  });

  it('arm B: system is the S0/S1/H prefix with NO volatile blocks; the human message carries them', () => {
    const { system, human } = buildArmMessages('B', buildInputs());
    expect(system.startsWith(`${PLATFORM_CONSTRAINTS}\n\n${OUTPUT_CONSTRAINTS}`)).toBe(true);
    // (<contextual_references> is checked by CONTENT below — the tag NAME
    // legitimately appears inside OUTPUT_CONSTRAINTS' scaffolding-ban rule.)
    // <context> is in that ban rule too, so its OPENING tag is present in every
    // system message as static S0 text; the closing form is emitted only by the
    // rendered volatile block, which is what this arm is asserting about.
    for (const tag of ['</context>', '<memory_archive', '<facts']) {
      expect(system).not.toContain(tag);
      expect(human).toContain(tag);
    }
    // The roster and the location sit on the SYSTEM side — both are stable for
    // the channel. Pinned in the same loop shape as the volatile tags so an
    // arm-pairing regression that moves them cannot pass silently.
    for (const tag of ['<participants>', '<location']) {
      expect(system).toContain(tag);
      expect(human).not.toContain(tag);
    }
    expect(human).toContain('<contextual_references>');
    // References render ONCE in B.
    expect(system).not.toContain('the seed catalog');
  });

  it('arm framing wording: A carries the old framing, B the restructure framing', () => {
    const a = buildArmMessages('A', buildInputs());
    const b = buildArmMessages('B', buildInputs());
    expect(a.system).toContain('SUMMARIZED NOTES');
    expect(b.human).toContain('your own recalled memories');
    expect(b.human).not.toContain('SUMMARIZED NOTES');
  });

  it('arm B2 is byte-identical to arm B (the sampling-noise control differs only at generation)', () => {
    const inputs = buildInputs();
    expect(buildArmMessages('B2', inputs)).toEqual(buildArmMessages('B', inputs));
  });

  it('arm C differs from B ONLY by OUTPUT_CONSTRAINTS position (prefix → tail)', () => {
    const inputs = buildInputs();
    const b = buildArmMessages('B', inputs);
    const c = buildArmMessages('C', inputs);
    expect(c.human).toBe(b.human);
    expect(c.system.endsWith(`\n\n${OUTPUT_CONSTRAINTS}`)).toBe(true);
    // Reconstruct: removing the block from both leaves identical remainders.
    const stripped = (text: string): string =>
      text
        .replace(`${OUTPUT_CONSTRAINTS}`, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    expect(stripped(c.system)).toBe(stripped(b.system));
  });

  it('arm C transform hard-errors when B stops matching the expected S0 prefix shape', () => {
    expect(() => moveOutputConstraintsToTail('<something_else>')).toThrow(
      /update the remedy transform/
    );
  });

  it('arm B renders <recent_days usage="continuity_do_not_recite"> in human (not system) and omits it when unset', () => {
    const withDigest = buildInputs();
    withDigest.context.recentDaysDigest = 'Yesterday we drafted the rooftop trellis layout.';
    const rendered = buildArmMessages('B', withDigest);
    expect(rendered.human).toContain('<recent_days usage="continuity_do_not_recite">');
    expect(rendered.human).toContain('Yesterday we drafted the rooftop trellis layout.');
    expect(rendered.system).not.toContain('</recent_days>');

    const withoutDigest = buildInputs();
    const omitted = buildArmMessages('B', withoutDigest);
    expect(omitted.human).not.toContain('</recent_days>');
    expect(omitted.system).not.toContain('</recent_days>');
  });

  it('arm B renders <character_participant><about source="generated_summary"> in system (not human) ONLY when rawConversationHistory carries a sibling turn', () => {
    const siblingHistory: StructuredHistoryEntry[] = [
      {
        id: 'msg-sib-1',
        role: 'assistant',
        content: 'I brought basil seeds.',
        createdAt: '2026-07-15T11:55:00Z',
        personalityId: 'sibling-id-1',
        personalityName: 'Orion',
      },
    ];
    const withHistory = buildInputs();
    withHistory.context.rawConversationHistory = siblingHistory;
    withHistory.context.characterBlurbs = {
      'sibling-id-1': 'A meticulous botanist who catalogues heirloom seeds.',
    };
    const rendered = buildArmMessages('B', withHistory);
    expect(rendered.system).toContain('<character_participant');
    expect(rendered.system).toContain('<about source="generated_summary">');
    expect(rendered.system).toContain('A meticulous botanist who catalogues heirloom seeds.');
    expect(rendered.human).not.toContain('<about source="generated_summary">');

    // Pin the coupling: supplying characterBlurbs without rawConversationHistory
    // leaves extractCharacterParticipants empty so no blurb renders.
    const withoutHistory = buildInputs();
    withoutHistory.context.characterBlurbs = {
      'sibling-id-1': 'A meticulous botanist who catalogues heirloom seeds.',
    };
    const unrendered = buildArmMessages('B', withoutHistory);
    expect(unrendered.system).not.toContain('<about source="generated_summary">');
    expect(unrendered.system).not.toContain('A meticulous botanist');
  });
});

describe('fetchVoiceEnrichments', () => {
  const RESPONDING_PERSONALITY = { id: 'resp-id', name: 'Lyra', slug: 'lyra' };
  const SIBLING_HISTORY: StructuredHistoryEntry[] = [
    {
      id: 'h-1',
      role: 'user',
      content: 'hey everyone',
      createdAt: '2026-07-15T11:50:00Z',
      personaId: 'persona-1',
      personaName: 'Vee',
    },
    {
      id: 'h-2',
      role: 'assistant',
      content: 'hello from sibling',
      createdAt: '2026-07-15T11:51:00Z',
      personalityId: 'sib-1',
      personalityName: 'Orion',
    },
  ];

  function createMockDataSource(
    overrides?: Partial<VoiceEnrichmentDataSource>
  ): VoiceEnrichmentDataSource {
    return {
      getRosterBlurbsByIds: vi
        .fn<VoiceEnrichmentDataSource['getRosterBlurbsByIds']>()
        .mockResolvedValue(new Map([['sib-1', 'Orion is an astronomer.']])),
      getRecentDaysDigest: vi
        .fn<VoiceEnrichmentDataSource['getRecentDaysDigest']>()
        .mockResolvedValue({
          text: 'Over the last few days we sketched a rooftop greenhouse.',
          generatedAt: new Date('2026-07-15T06:00:00Z'),
          sourceEpoch: new Date('2026-07-01T00:00:00Z'),
        }),
      getContextEpoch: vi
        .fn<VoiceEnrichmentDataSource['getContextEpoch']>()
        .mockResolvedValue(new Date('2026-07-01T00:00:00Z')),
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_DATE);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fetches characterBlurbs and recentDaysDigest with exact dataSource arguments', async () => {
    const dataSource = createMockDataSource();
    const result = await fetchVoiceEnrichments({
      dataSource,
      historyEntries: SIBLING_HISTORY,
      personality: RESPONDING_PERSONALITY,
      activePersonaId: 'persona-1',
      internalUserId: 'internal-user-1',
      now: FIXED_DATE,
    });

    expect(dataSource.getRosterBlurbsByIds).toHaveBeenCalledWith(['sib-1']);
    expect(dataSource.getContextEpoch).toHaveBeenCalledWith(
      'internal-user-1',
      'resp-id',
      'persona-1'
    );
    expect(dataSource.getRecentDaysDigest).toHaveBeenCalledWith('persona-1', 'resp-id');
    expect(result).toEqual({
      characterBlurbs: { 'sib-1': 'Orion is an astronomer.' },
      recentDaysDigest: 'Over the last few days we sketched a rooftop greenhouse.',
      status: {
        characterBlurbs: { status: 'included', count: 1 },
        recentDaysDigest: { status: 'included', count: 1 },
      },
    });
  });

  it('omits both enrichments without hitting dataSource when explicitly disabled', async () => {
    const dataSource = createMockDataSource();
    const result = await fetchVoiceEnrichments({
      dataSource,
      historyEntries: SIBLING_HISTORY,
      personality: RESPONDING_PERSONALITY,
      activePersonaId: 'persona-1',
      internalUserId: 'internal-user-1',
      now: FIXED_DATE,
      includeCharacterBlurbs: false,
      includeRecentDaysDigest: false,
    });

    expect(dataSource.getRosterBlurbsByIds).not.toHaveBeenCalled();
    expect(dataSource.getContextEpoch).not.toHaveBeenCalled();
    expect(dataSource.getRecentDaysDigest).not.toHaveBeenCalled();
    expect(result).toEqual({
      characterBlurbs: undefined,
      recentDaysDigest: undefined,
      status: {
        characterBlurbs: { status: 'omitted', reason: 'disabled' },
        recentDaysDigest: { status: 'omitted', reason: 'disabled' },
      },
    });
  });

  it('reports no-active-persona and skips digest lookup when activePersonaId is absent', async () => {
    const dataSource = createMockDataSource();
    const result = await fetchVoiceEnrichments({
      dataSource,
      historyEntries: SIBLING_HISTORY,
      personality: RESPONDING_PERSONALITY,
      now: FIXED_DATE,
    });

    expect(dataSource.getRecentDaysDigest).not.toHaveBeenCalled();
    expect(dataSource.getContextEpoch).not.toHaveBeenCalled();
    expect(result.recentDaysDigest).toBeUndefined();
    expect(result.status.recentDaysDigest).toEqual({
      status: 'omitted',
      reason: 'no-active-persona',
    });
  });

  it('reports gated-out when digest is stale or its sourceEpoch mismatches currentEpoch', async () => {
    const staleDataSource = createMockDataSource({
      getRecentDaysDigest: vi.fn().mockResolvedValue({
        text: 'Ancient summary',
        generatedAt: new Date('2026-06-01T00:00:00Z'),
        sourceEpoch: new Date('2026-07-01T00:00:00Z'),
      }),
    });
    const stale = await fetchVoiceEnrichments({
      dataSource: staleDataSource,
      historyEntries: SIBLING_HISTORY,
      personality: RESPONDING_PERSONALITY,
      activePersonaId: 'persona-1',
      internalUserId: 'internal-user-1',
      now: FIXED_DATE,
    });
    expect(stale.recentDaysDigest).toBeUndefined();
    expect(stale.status.recentDaysDigest).toEqual({
      status: 'included',
      count: 0,
      reason: 'gated-out',
    });

    const mismatchedEpochDataSource = createMockDataSource({
      getContextEpoch: vi.fn().mockResolvedValue(new Date('2026-07-10T00:00:00Z')),
    });
    const mismatched = await fetchVoiceEnrichments({
      dataSource: mismatchedEpochDataSource,
      historyEntries: SIBLING_HISTORY,
      personality: RESPONDING_PERSONALITY,
      activePersonaId: 'persona-1',
      internalUserId: 'internal-user-1',
      now: FIXED_DATE,
    });
    expect(mismatched.recentDaysDigest).toBeUndefined();
    expect(mismatched.status.recentDaysDigest).toEqual({
      status: 'included',
      count: 0,
      reason: 'gated-out',
    });
  });

  it('reports not-found when no digest row exists and no-sibling-characters when history has no siblings', async () => {
    const dataSource = createMockDataSource({
      getRecentDaysDigest: vi.fn().mockResolvedValue(null),
    });
    const result = await fetchVoiceEnrichments({
      dataSource,
      historyEntries: [
        {
          id: 'h-self',
          role: 'assistant',
          content: 'only self',
          createdAt: '2026-07-15T11:51:00Z',
          personalityId: 'resp-id',
          personalityName: 'Lyra',
        },
      ],
      personality: RESPONDING_PERSONALITY,
      activePersonaId: 'persona-1',
      internalUserId: 'internal-user-1',
      now: FIXED_DATE,
    });

    expect(dataSource.getRosterBlurbsByIds).not.toHaveBeenCalled();
    expect(result.status).toEqual({
      characterBlurbs: { status: 'included', count: 0, reason: 'no-sibling-characters' },
      recentDaysDigest: { status: 'included', count: 0, reason: 'not-found' },
    });
  });
});

describe('describeEnrichmentStatus', () => {
  it('reports included when characterBlurbs + rawConversationHistory and recentDaysDigest are supplied', () => {
    const status = describeEnrichmentStatus({
      userId: 'u-1',
      rawConversationHistory: [{ id: '1', role: 'assistant', content: 'hi' }],
      characterBlurbs: { 'sib-1': 'A crisp summary.', 'sib-2': '' },
      recentDaysDigest: 'Recent notes.',
    });
    expect(status).toEqual({
      characterBlurbs: { status: 'included', count: 1 },
      recentDaysDigest: { status: 'included', count: 1 },
    });
  });

  it('flags missing-raw-history when characterBlurbs is supplied without rawConversationHistory', () => {
    const status = describeEnrichmentStatus({
      userId: 'u-1',
      characterBlurbs: { 'sib-1': 'A crisp summary.' },
    });
    expect(status).toEqual({
      characterBlurbs: { status: 'omitted', count: 0, reason: 'missing-raw-history' },
      recentDaysDigest: { status: 'omitted', reason: 'not-supplied' },
    });
  });

  it('reports omitted when neither enrichment is supplied', () => {
    expect(describeEnrichmentStatus({ userId: 'u-1' })).toEqual({
      characterBlurbs: { status: 'omitted', reason: 'not-supplied' },
      recentDaysDigest: { status: 'omitted', reason: 'not-supplied' },
    });
  });
});
