import { describe, it, expect } from 'vitest';

import { applyVariantToTurn, baseMessagesForTurn, preflightVariants } from './variants.js';
import { VariantApplyError } from './variants.js';
import type { ReplayMessage, ReplaySection, SavedTurn, Variant } from './types.js';

declare module 'vitest' {
  interface Assertion<T> {
    /** Asserts the string contains exactly one occurrence of needle. */
    toContainOnce(this: Assertion<T>, needle: string): void;
  }
}

const SECTIONS: { id: string; tier: ReplaySection['tier']; text: string }[] = [
  { id: 'platform_constraints', tier: 'S0', text: 'PLATFORM RULES stand in for real constraints' },
  { id: 'system_identity', tier: 'S1', text: 'You are LILITH, the OLD VOICE lives here' },
  { id: 'location', tier: 'S1', text: 'Location: a quiet tower room' },
];

function buildSystem(): { content: string; sections: ReplaySection[] } {
  const sections: ReplaySection[] = [];
  let offset = 0;
  const parts: string[] = [];
  for (const section of SECTIONS) {
    if (parts.length > 0) offset += 2;
    sections.push({ id: section.id, tier: section.tier, chars: section.text.length, offset });
    parts.push(section.text);
    offset += section.text.length;
  }
  return { content: parts.join('\n\n'), sections };
}

function makeTurn(overrides: Partial<SavedTurn> = {}): SavedTurn {
  const system = buildSystem();
  return {
    id: 'turn-1',
    requestId: 'req-1',
    createdAt: new Date().toISOString(),
    personalityId: null,
    channelId: null,
    guildId: null,
    model: 'glm-5.3',
    provider: 'zai-coding',
    durationMs: 1000,
    data: {
      assembledPrompt: {
        messages: [
          { role: 'system', content: system.content },
          {
            role: 'user',
            content: 'history turn one <prior_conversations>old text</prior_conversations>',
          },
          { role: 'user', content: 'the trigger turn' },
        ],
        systemPromptSections: system.sections,
        totalTokenEstimate: 123,
      },
      llmConfig: { model: 'glm-5.3', provider: 'zai-coding', temperature: 1 },
      meta: { requestId: 'req-1' },
    },
    ...overrides,
  };
}

expect.extend({
  toContainOnce(received: string, needle: string) {
    const count = received.split(needle).length - 1;
    return {
      pass: count === 1,
      message: (): string => `expected exactly one "${needle}", found ${count}`,
    };
  },
});

describe('replace-in-section', () => {
  it('replaces inside the section span only and leaves the rest byte-identical', () => {
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'calm',
      edits: [
        {
          kind: 'replace-in-section',
          section: 'system_identity',
          find: 'OLD VOICE',
          replacement: 'NEW VOICE',
        },
      ],
    });
    const sys = out[0].content;
    expect(sys).toContain('NEW VOICE');
    expect(sys).toContain('PLATFORM RULES');
    expect(sys).toContain('Location: a quiet tower room');
    expect(sys).not.toContain('OLD VOICE');
  });

  it('does not touch a matching substring outside the section span', () => {
    const turn = makeTurn();
    turn.data.assembledPrompt?.messages?.push({ role: 'user', content: 'the OLD VOICE echo' });
    const out = applyVariantToTurn(turn, {
      name: 'calm',
      edits: [
        {
          kind: 'replace-in-section',
          section: 'system_identity',
          find: 'OLD VOICE',
          replacement: 'NEW VOICE',
        },
      ],
    });
    expect(out.at(-1)?.content).toBe('the OLD VOICE echo');
  });

  it('fails loudly naming the missing find and the available section ids', () => {
    const turn = makeTurn();
    expect(() =>
      applyVariantToTurn(turn, {
        name: 'calm',
        edits: [
          {
            kind: 'replace-in-section',
            section: 'system_identity',
            find: 'ABSENT',
            replacement: 'X',
          },
        ],
      })
    ).toThrow(VariantApplyError);
    try {
      applyVariantToTurn(turn, {
        name: 'calm',
        edits: [
          {
            kind: 'replace-in-section',
            section: 'system_identity',
            find: 'ABSENT',
            replacement: 'X',
          },
        ],
      });
    } catch (error) {
      expect((error as VariantApplyError).failure.missingTarget).toContain('ABSENT');
      expect((error as VariantApplyError).failure.available).toContain('system_identity');
    }
  });

  it('fails loudly naming the missing section id', () => {
    const turn = makeTurn();
    expect(() =>
      applyVariantToTurn(turn, {
        name: 'calm',
        edits: [
          {
            kind: 'replace-in-section',
            section: 'no_such_section',
            find: 'OLD',
            replacement: 'NEW',
          },
        ],
      })
    ).toThrow(/no_such_section/);
    try {
      applyVariantToTurn(turn, {
        name: 'calm',
        edits: [
          {
            kind: 'replace-in-section',
            section: 'no_such_section',
            find: 'OLD',
            replacement: 'NEW',
          },
        ],
      });
    } catch (error) {
      expect((error as VariantApplyError).failure.available).toContain('platform_constraints');
    }
  });
});

describe('replace-section', () => {
  it('rewrites the whole section span and keeps the rest of the message', () => {
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'identity-swap',
      edits: [{ kind: 'replace-section', section: 'system_identity', text: 'You are RIN.' }],
    });
    const sys = out[0].content;
    expect(sys).toContainOnce('You are RIN.');
    expect(sys).not.toContain('LILITH');
    expect(sys.startsWith('PLATFORM RULES')).toBe(true);
    expect(sys.endsWith('Location: a quiet tower room')).toBe(true);
  });

  it('fails loudly on a missing section id', () => {
    const turn = makeTurn();
    expect(() =>
      applyVariantToTurn(turn, {
        name: 'x',
        edits: [{ kind: 'replace-section', section: 'missing', text: 'T' }],
      })
    ).toThrow(/missing/);
  });

  it('a length-changing edit on an earlier section does not shift a later section’s span', () => {
    // Section offsets are absolute in the ORIGINAL system message, but edits
    // apply sequentially: shrinking platform_constraints (44 chars → 5) shifts
    // every later section by -39, so the location edit must run against the
    // delta-translated offset — otherwise it misses its span entirely.
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'two-edit',
      edits: [
        { kind: 'replace-section', section: 'platform_constraints', text: 'SHORT' },
        {
          kind: 'replace-in-section',
          section: 'location',
          find: 'quiet tower room',
          replacement: 'loud market square',
        },
      ],
    });
    const sys = out[0].content;
    expect(sys.startsWith('SHORT\n\nYou are LILITH, the OLD VOICE lives here')).toBe(true);
    expect(sys.endsWith('Location: a loud market square')).toBe(true);
    expect(sys).toContainOnce('loud market square');
  });

  it('the same holds when the earlier edit is a replace-in-section shrink', () => {
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'two-edit',
      edits: [
        // Shrinks platform_constraints by 33 chars ('stand in for real ' removed).
        {
          kind: 'replace-in-section',
          section: 'platform_constraints',
          find: 'stand in for real ',
          replacement: '',
        },
        {
          kind: 'replace-in-section',
          section: 'location',
          find: 'quiet tower room',
          replacement: 'loud market square',
        },
      ],
    });
    const sys = out[0].content;
    expect(sys.startsWith('PLATFORM RULES constraints')).toBe(true);
    expect(sys).toContain('You are LILITH, the OLD VOICE lives here');
    expect(sys.endsWith('Location: a loud market square')).toBe(true);
  });

  it('two edits on the SAME section hit its live span — the second sees the first’s shrink', () => {
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'two-edit',
      edits: [
        // Shrink platform_constraints: 44 → 26 chars.
        {
          kind: 'replace-in-section',
          section: 'platform_constraints',
          find: 'stand in for real ',
          replacement: '',
        },
        // 'constraints' sits at the section's tail: under the old running-delta
        // math the second edit started at offset − 18 (inside the PREVIOUS
        // content) and sliced a stale 44-char span, missing it entirely.
        {
          kind: 'replace-in-section',
          section: 'platform_constraints',
          find: 'constraints',
          replacement: 'limits',
        },
      ],
    });
    const sys = out[0].content;
    expect(sys.startsWith('PLATFORM RULES limits\n\nYou are LILITH')).toBe(true);
    expect(sys).toContainOnce('PLATFORM RULES');
    expect(sys.endsWith('Location: a quiet tower room')).toBe(true);
  });

  it('a replace-section shrink then a second edit on the SAME FIRST section hits the right span', () => {
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'two-edit',
      edits: [
        // Shrinks the FIRST section (offset 0) from 44 to 5 chars.
        { kind: 'replace-section', section: 'platform_constraints', text: 'SHORT' },
        // The second edit's span is the shrunken section itself — under the
        // old math the effective offset went NEGATIVE (−39) and the stale
        // 44-char slice resolved past the far end of the message.
        {
          kind: 'replace-in-section',
          section: 'platform_constraints',
          find: 'SHORT',
          replacement: 'SHORTER',
        },
      ],
    });
    const sys = out[0].content;
    expect(sys.startsWith('SHORTER\n\nYou are LILITH')).toBe(true);
    expect(sys).toContainOnce('SHORTER');
    expect(sys.endsWith('Location: a quiet tower room')).toBe(true);
  });
});

describe('append-system', () => {
  it('appends the block to the system message content after a separator', () => {
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'voice-note',
      edits: [{ kind: 'append-system', text: '<voice_note>be blunt</voice_note>' }],
    });
    expect(out[0].role).toBe('system');
    expect(out[0].content.endsWith('\n\n<voice_note>be blunt</voice_note>')).toBe(true);
    expect(out.length).toBe(3);
  });
});

describe('append-after-history', () => {
  it('appends to the last non-system message (the logged shape embeds per-turn text there)', () => {
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'nudge',
      edits: [{ kind: 'append-after-history', text: 'Answer in one paragraph.' }],
    });
    expect(out.length).toBe(3);
    expect(out.at(-1)?.role).toBe('user');
    expect(out.at(-1)?.content.endsWith('\n\nAnswer in one paragraph.')).toBe(true);
    expect(out[0].content).toBe(turn.data.assembledPrompt?.messages?.[0]?.content);
  });

  it('fails loudly when the turn has only the system message', () => {
    const turn = makeTurn({
      data: { assembledPrompt: { messages: [{ role: 'system', content: 'only' }] } },
    });
    expect(() =>
      applyVariantToTurn(turn, {
        name: 'nudge',
        edits: [{ kind: 'append-after-history', text: 'X' }],
      })
    ).toThrow(VariantApplyError);
  });
});

describe('remove-block', () => {
  it('deletes every tagged span across messages', () => {
    const turn = makeTurn();
    const out = applyVariantToTurn(turn, {
      name: 'scrub',
      edits: [{ kind: 'remove-block', tag: 'prior_conversations' }],
    });
    expect(out[1].content).not.toContain('<prior_conversations>');
    expect(out[1].content).not.toContain('old text');
    expect(out[1].content).toContain('history turn one');
  });

  it('tolerates attributes on the opening tag', () => {
    const turn = makeTurn();
    turn.data.assembledPrompt?.messages?.splice(1, 1, {
      role: 'user',
      content: 'before <recent_days source="channel">tail</recent_days> after',
    });
    const out = applyVariantToTurn(turn, {
      name: 'scrub',
      edits: [{ kind: 'remove-block', tag: 'recent_days' }],
    });
    expect(out[1].content).toBe('before  after');
  });

  it('fails loudly naming the missing tag and the tags actually present', () => {
    const turn = makeTurn();
    try {
      applyVariantToTurn(turn, {
        name: 'scrub',
        edits: [{ kind: 'remove-block', tag: 'memory_archive' }],
      });
      expect.unreachable('should have thrown');
    } catch (error) {
      const failure = (error as VariantApplyError).failure;
      expect(failure.missingTarget).toContain('<memory_archive>');
      expect(failure.available).toContain('prior_conversations');
    }
  });

  it('rejects a tag outside the [a-z][a-z0-9_-]* shape before any RegExp is built', () => {
    const turn = makeTurn();
    // A `.` in the tag would match ANY character between the literal tags;
    // the shape check is what keeps metacharacters out of the pattern.
    for (const badTag of ['memory.archive', '.*', 'MEMORY_ARCHIVE', 'a b']) {
      expect(() =>
        applyVariantToTurn(turn, { name: 'scrub', edits: [{ kind: 'remove-block', tag: badTag }] })
      ).toThrow(/not a valid tag name/);
    }
  });
});

describe('applyVariantToTurn invariants', () => {
  it('mutates a deep clone — the saved turn on disk stays untouched', () => {
    const turn = makeTurn();
    const before = JSON.stringify(turn);
    applyVariantToTurn(turn, {
      name: 'calm',
      edits: [
        {
          kind: 'replace-in-section',
          section: 'system_identity',
          find: 'OLD VOICE',
          replacement: 'NEW VOICE',
        },
      ],
    });
    expect(JSON.stringify(turn)).toBe(before);
  });

  it('fails loudly on a turn without a saved assembled prompt', () => {
    const turn = makeTurn({ data: {} });
    expect(() =>
      applyVariantToTurn(turn, { name: 'x', edits: [{ kind: 'append-system', text: 'T' }] })
    ).toThrow(/assembledPrompt\.messages/);
  });
});

describe('baseMessagesForTurn', () => {
  it('returns the logged messages as a deep clone', () => {
    const turn = makeTurn();
    const base: ReplayMessage[] = baseMessagesForTurn(turn);
    expect(base).toEqual(turn.data.assembledPrompt?.messages);
    base[0].content = 'mutated';
    expect(turn.data.assembledPrompt?.messages?.[0]?.content).not.toBe('mutated');
  });
});

describe('preflightVariants', () => {
  it('collects every (turn × variant) missing target before any spend', () => {
    const turns = [makeTurn(), makeTurn({ requestId: 'req-2' })];
    turns[1].data.assembledPrompt?.messages?.splice(1, 1, {
      role: 'user',
      content: 'no block here',
    });
    const variants: Variant[] = [
      { name: 'scrub', edits: [{ kind: 'remove-block', tag: 'prior_conversations' }] },
      {
        name: 'absent-section',
        edits: [{ kind: 'replace-section', section: 'missing', text: 'T' }],
      },
    ];
    const issues = preflightVariants(turns, variants);
    // 'scrub' fails only on turn 1 (its block was removed above);
    // 'absent-section' fails both turns; no cross-talk.
    expect(issues).toHaveLength(3);
    const pairs = new Set(issues.map(issue => `${issue.variantName}@${issue.turnIdx}`));
    expect(pairs).toEqual(new Set(['scrub@1', 'absent-section@0', 'absent-section@1']));
    expect(issues[0].turnId).toBe('req-1');
  });

  it('returns no issues when every target resolves', () => {
    const issues = preflightVariants(
      [makeTurn()],
      [
        {
          name: 'calm',
          edits: [
            {
              kind: 'replace-in-section',
              section: 'system_identity',
              find: 'OLD VOICE',
              replacement: 'N',
            },
          ],
        },
      ]
    );
    expect(issues).toHaveLength(0);
  });

  it('rejects the reserved "base-floor" variant name (judge floor-row key collision)', () => {
    expect(() =>
      preflightVariants(
        [makeTurn()],
        [{ name: 'base-floor', edits: [{ kind: 'append-system', text: 'x' }] }]
      )
    ).toThrow(/reserved/);
  });

  it('rejects a variant name outside the --label charset before any spend', () => {
    // Arm file names derive from the variant name; "/" would escape the run
    // dir and whitespace/`..` would collide or traverse.
    for (const badName of ['bad/name', 'has space', 'a..b', '']) {
      expect(() =>
        preflightVariants(
          [makeTurn()],
          [{ name: badName, edits: [{ kind: 'append-system', text: 'x' }] }]
        )
      ).toThrow(/variant name/);
    }
  });

  it('rejects duplicate variant names before any spend', () => {
    const variant: Variant = { name: 'dupe', edits: [{ kind: 'append-system', text: 'x' }] };
    expect(() => preflightVariants([makeTurn()], [variant, { ...variant, edits: [] }])).toThrow(
      /duplicate variant name/
    );
  });
});
