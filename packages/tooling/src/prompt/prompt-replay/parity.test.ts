import { describe, expect, it } from 'vitest';

import {
  compareSamples,
  compareTurnPrompts,
  DEV_SYNC_EXCLUSIONS,
  formatParitySummary,
} from './parity.js';
import type { ReplayMessage, ReplaySection, SampleFile, SavedTurn } from './types.js';

function makeTurn(opts: {
  id: string;
  requestId?: string;
  messages: ReplayMessage[];
  sections: ReplaySection[];
}): SavedTurn {
  return {
    id: opts.id,
    requestId: opts.requestId ?? `req-${opts.id}`,
    createdAt: '2026-07-15T12:00:00.000Z',
    personalityId: 'pers-1',
    channelId: 'chan-1',
    guildId: 'guild-1',
    model: 'glm-5.3',
    provider: 'zai-coding',
    durationMs: 1000,
    data: {
      assembledPrompt: {
        messages: opts.messages,
        systemPromptSections: opts.sections,
        totalTokenEstimate: 100,
      },
      llmConfig: { model: 'glm-5.3', provider: 'zai-coding' },
    },
  };
}

function makeSample(turns: SavedTurn[]): SampleFile {
  return {
    savedAt: '2026-07-15T12:00:00.000Z',
    env: 'dev',
    days: 7,
    turns,
  };
}

describe('compareTurnPrompts', () => {
  it('marks identical turns as exactMatch and every section identical', () => {
    const sys = 'ALPHA_SECRET\n\nBETA_SECRET';
    const sections: ReplaySection[] = [
      { id: 'platform_constraints', tier: 'S0', offset: 0, chars: 12 },
      { id: 'system_identity', tier: 'S1', offset: 14, chars: 11 },
    ];
    const messages: ReplayMessage[] = [
      { role: 'system', content: sys },
      { role: 'user', content: 'PRIVATE_USER_LINE' },
    ];

    const exact = makeTurn({ id: 't1', messages, sections });
    const rebuilt = makeTurn({ id: 't1', messages: structuredClone(messages), sections });
    const delta = compareTurnPrompts(exact, rebuilt);

    expect(delta.exactMatch).toBe(true);
    expect(delta.roleSequenceMatch).toBe(true);
    expect(delta.systemExactMatch).toBe(true);
    expect(delta.messageCountDelta).toBe(0);
    expect(delta.totalCharsDelta).toBe(0);
    expect(delta.sectionDeltas).toEqual([
      {
        id: 'platform_constraints',
        tier: 'S0',
        status: 'identical',
        exactChars: 12,
        rebuiltChars: 12,
        charsDelta: 0,
      },
      {
        id: 'system_identity',
        tier: 'S1',
        status: 'identical',
        exactChars: 11,
        rebuiltChars: 11,
        charsDelta: 0,
      },
    ]);

    // Privacy invariant: zero prompt text appears anywhere in the serialized delta.
    const serialized = JSON.stringify(delta);
    expect(serialized).not.toContain('ALPHA_SECRET');
    expect(serialized).not.toContain('BETA_SECRET');
    expect(serialized).not.toContain('PRIVATE_USER_LINE');
  });

  it('detects a same-length different-content section as changed (byte/text equality, not char length alone)', () => {
    const exact = makeTurn({
      id: 't1',
      messages: [
        { role: 'system', content: 'AAAA_1111\n\nBBBB_2222' },
        { role: 'user', content: 'hi' },
      ],
      sections: [
        { id: 'platform_constraints', tier: 'S0', offset: 0, chars: 9 },
        { id: 'participants', tier: 'S1', offset: 11, chars: 9 },
      ],
    });
    const rebuilt = makeTurn({
      id: 't1',
      messages: [
        { role: 'system', content: 'AAAA_1111\n\nCCCC_9999' },
        { role: 'user', content: 'hi' },
      ],
      sections: [
        { id: 'platform_constraints', tier: 'S0', offset: 0, chars: 9 },
        { id: 'participants', tier: 'S1', offset: 11, chars: 9 },
      ],
    });

    const delta = compareTurnPrompts(exact, rebuilt);
    expect(delta.exactMatch).toBe(false);
    expect(delta.systemExactMatch).toBe(false);
    expect(delta.sectionDeltas).toEqual([
      {
        id: 'platform_constraints',
        tier: 'S0',
        status: 'identical',
        exactChars: 9,
        rebuiltChars: 9,
        charsDelta: 0,
      },
      {
        id: 'participants',
        tier: 'S1',
        status: 'changed',
        exactChars: 9,
        rebuiltChars: 9,
        charsDelta: 0,
      },
    ]);
  });

  it('tracks added and removed sections and message count mismatches', () => {
    const exact = makeTurn({
      id: 't1',
      messages: [
        { role: 'system', content: 'SYS_PART\n\nCHAT_LOG_PART' },
        { role: 'user', content: 'hi' },
      ],
      sections: [
        { id: 'platform_constraints', tier: 'S0', offset: 0, chars: 8 },
        { id: 'chat_log', tier: 'H', offset: 10, chars: 13 },
      ],
    });
    const rebuilt = makeTurn({
      id: 't1',
      messages: [
        { role: 'system', content: 'SYS_PART\n\nEXTRA_SEC' },
        { role: 'user', content: 'prior' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'hi' },
      ],
      sections: [
        { id: 'platform_constraints', tier: 'S0', offset: 0, chars: 8 },
        { id: 'protocol', tier: 'S1', offset: 10, chars: 9 },
      ],
    });

    const delta = compareTurnPrompts(exact, rebuilt);
    expect(delta.messageCountDelta).toBe(2);
    expect(delta.roleSequenceMatch).toBe(false);
    expect(delta.sectionDeltas).toEqual([
      {
        id: 'platform_constraints',
        tier: 'S0',
        status: 'identical',
        exactChars: 8,
        rebuiltChars: 8,
        charsDelta: 0,
      },
      {
        id: 'chat_log',
        tier: 'H',
        status: 'removed',
        exactChars: 13,
        rebuiltChars: 0,
        charsDelta: -13,
      },
      {
        id: 'protocol',
        tier: 'S1',
        status: 'added',
        exactChars: 0,
        rebuiltChars: 9,
        charsDelta: 9,
      },
    ]);
  });
});

describe('compareSamples & formatParitySummary', () => {
  it('matches turns by id or requestId fallback, counts unmatched turns, and discloses all dev sync exclusions', () => {
    const exact = makeSample([
      makeTurn({
        id: 'id-1',
        requestId: 'req-1',
        messages: [
          { role: 'system', content: 'SAME_SYS' },
          { role: 'user', content: 'SAME_USER' },
        ],
        sections: [{ id: 'platform_constraints', tier: 'S0', offset: 0, chars: 8 }],
      }),
      makeTurn({
        id: 'id-2-exact',
        requestId: 'req-2-shared',
        messages: [
          { role: 'system', content: 'EXACT_SYS' },
          { role: 'user', content: 'USER_TEXT' },
        ],
        sections: [{ id: 'platform_constraints', tier: 'S0', offset: 0, chars: 9 }],
      }),
      makeTurn({
        id: 'exact-only',
        requestId: 'req-exact-only',
        messages: [{ role: 'system', content: 'ONLY_EXACT' }],
        sections: [],
      }),
    ]);

    const rebuilt = makeSample([
      makeTurn({
        id: 'id-1',
        requestId: 'req-1',
        messages: [
          { role: 'system', content: 'SAME_SYS' },
          { role: 'user', content: 'SAME_USER' },
        ],
        sections: [{ id: 'platform_constraints', tier: 'S0', offset: 0, chars: 8 }],
      }),
      makeTurn({
        id: 'id-2-rebuilt',
        requestId: 'req-2-shared',
        messages: [
          { role: 'system', content: 'REBUILT_SYS' },
          { role: 'user', content: 'USER_TEXT' },
        ],
        sections: [{ id: 'platform_constraints', tier: 'S0', offset: 0, chars: 11 }],
      }),
      makeTurn({
        id: 'rebuilt-only',
        requestId: 'req-rebuilt-only',
        messages: [{ role: 'system', content: 'ONLY_REBUILT' }],
        sections: [],
      }),
    ]);

    const report = compareSamples(exact, rebuilt);
    expect(report.matchedTurns).toBe(2);
    expect(report.exactOnlyCount).toBe(1);
    expect(report.rebuiltOnlyCount).toBe(1);
    expect(report.exactMatchCount).toBe(1);
    expect(report.systemExactMatchCount).toBe(1);
    expect(report.messageCountMismatchCount).toBe(0);
    expect(report.sectionSummary).toEqual([
      {
        id: 'platform_constraints',
        identical: 1,
        changed: 1,
        added: 0,
        removed: 0,
        totalCharsDelta: 2,
      },
    ]);
    expect(report.disclosedExclusions).toBe(DEV_SYNC_EXCLUSIONS);

    const summary = formatParitySummary(report);
    expect(summary).toContain('Matched turns: 2 (exact-only: 1, rebuilt-only: 1)');
    expect(summary).toContain('persona_personality_digests');
    expect(summary).toContain('user_persona_history_configs.last_context_reset');
    expect(summary).toContain('admin_settings');
    expect(summary).toContain('user_guild_infos');
    expect(summary).toContain('personality_default_configs');
    expect(summary).toContain('[SYNCED] personalities.roster_blurb');
    expect(summary).not.toContain('SAME_USER');
    expect(summary).not.toContain('REBUILT_SYS');
  });
});
