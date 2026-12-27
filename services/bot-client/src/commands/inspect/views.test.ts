import { describe, it, expect } from 'vitest';
import { MessageFlags } from 'discord.js';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import type { DiagnosticPayload } from '@tzurot/common-types/types/diagnostic';
import {
  buildFullJsonView,
  buildCompactJsonView,
  buildSystemPromptView,
  buildReasoningView,
  buildMemoryInspectorView,
  buildTokenBudgetView,
  buildVoiceAttributionView,
} from './views.js';
import { payloadForViewer } from './maskHeaderIdTags.js';
import type { ViewContext } from './viewContext.js';

/** Owner context — character internals are visible (existing test behavior) */
const OWNER_CTX: ViewContext = { canViewCharacter: true, isBotOwner: true };
/** Non-owner context — character internals are redacted */
const NON_OWNER_CTX: ViewContext = { canViewCharacter: false, isBotOwner: false };

function createMockPayload(overrides?: Partial<DiagnosticPayload>): DiagnosticPayload {
  return {
    meta: {
      requestId: 'test-req-123',
      personalityId: 'personality-uuid',
      personalityName: 'Test Personality',
      userId: '123456789',
      guildId: '987654321',
      channelId: '111222333',
      timestamp: '2026-01-22T12:00:00Z',
    },
    inputProcessing: {
      rawUserMessage: 'Hello',
      attachmentDescriptions: [],
      voiceTranscript: null,
      referencedMessageIds: [],
      referencedMessagesContent: [],
      searchQuery: 'hello',
    },
    memoryRetrieval: {
      memoriesFound: [
        { id: 'mem-1', score: 0.95, preview: 'Memory preview text', includedInPrompt: true },
        { id: 'mem-2', score: 0.52, preview: 'Low score memory', includedInPrompt: false },
      ],
      freshModeEnabled: false,
    },
    tokenBudget: {
      contextWindowSize: 128000,
      systemPromptTokens: 4000,
      memoryTokensUsed: 1000,
      historyTokensUsed: 92000,
      memoriesDropped: 1,
      historyMessagesDropped: 5,
    },
    assembledPrompt: {
      messages: [
        { role: 'system', content: '<persona>You are helpful.</persona>' },
        { role: 'user', content: 'Hello, how are you?' },
        { role: 'assistant', content: 'I am well, thank you!' },
      ],
      totalTokenEstimate: 100,
    },
    llmConfig: {
      model: 'claude-3-5-sonnet',
      provider: 'anthropic',
      temperature: 0.8,
      allParams: {},
    },
    llmResponse: {
      rawContent: 'Hi there!',
      finishReason: 'stop',
      promptTokens: 50,
      completionTokens: 10,
      modelUsed: 'claude-3-5-sonnet-20241022',
    },
    postProcessing: {
      transformsApplied: [],
      duplicateDetected: false,
      thinkingExtracted: false,
      thinkingContent: null,
      artifactsStripped: [],
      finalContent: 'Hi there!',
    },
    timing: {
      totalDurationMs: 1500,
      memoryRetrievalMs: 50,
      llmInvocationMs: 1400,
    },
    ...overrides,
  };
}

describe('buildFullJsonView', () => {
  it('should return a .json file attachment', () => {
    const payload = createMockPayload();
    const result = buildFullJsonView(payload, 'req-123', OWNER_CTX);

    expect(result.files).toHaveLength(1);
    expect(result.files![0].name).toBe('debug-req-123.json');
    expect(result.flags).toBe(MessageFlags.Ephemeral);
  });

  it('should contain the full payload as JSON', () => {
    const payload = createMockPayload();
    const result = buildFullJsonView(payload, 'req-123', OWNER_CTX);

    const content = result.files![0].attachment.toString();
    const parsed = JSON.parse(content);
    expect(parsed.meta.requestId).toBe('test-req-123');
    expect(parsed.assembledPrompt.messages[0].content).toContain('<persona>');
  });
});

describe('buildCompactJsonView', () => {
  it('should return a compact .json file', () => {
    const payload = createMockPayload();
    const result = buildCompactJsonView(payload, 'req-123', OWNER_CTX);

    expect(result.files).toHaveLength(1);
    expect(result.files![0].name).toContain('compact');
  });

  it('should replace system prompt with length summary', () => {
    const payload = createMockPayload();
    const result = buildCompactJsonView(payload, 'req-123', OWNER_CTX);

    const content = result.files![0].attachment.toString();
    const parsed = JSON.parse(content);
    const systemMsg = parsed.assembledPrompt.messages.find(
      (m: { role: string }) => m.role === 'system'
    );
    expect(systemMsg.content).toMatch(/\[system prompt: \d+ chars\]/);
  });

  it('should keep user/assistant messages intact', () => {
    const payload = createMockPayload();
    const result = buildCompactJsonView(payload, 'req-123', OWNER_CTX);

    const content = result.files![0].attachment.toString();
    const parsed = JSON.parse(content);
    const userMsg = parsed.assembledPrompt.messages.find(
      (m: { role: string }) => m.role === 'user'
    );
    expect(userMsg.content).toBe('Hello, how are you?');
  });

  it('should truncate long memory previews', () => {
    const payload = createMockPayload();
    payload.memoryRetrieval.memoriesFound[0].preview = 'x'.repeat(200);
    const result = buildCompactJsonView(payload, 'req-123', OWNER_CTX);

    const content = result.files![0].attachment.toString();
    const parsed = JSON.parse(content);
    expect(parsed.memoryRetrieval.memoriesFound[0].preview.length).toBeLessThanOrEqual(103);
  });
});

describe('buildSystemPromptView', () => {
  it('should return an .xml file', () => {
    const payload = createMockPayload();
    const result = buildSystemPromptView(payload, 'req-123', OWNER_CTX);

    expect(result.files).toHaveLength(1);
    expect(result.files![0].name).toContain('.xml');
  });

  it('should wrap content in SystemPrompt tags', () => {
    const payload = createMockPayload();
    const result = buildSystemPromptView(payload, 'req-123', OWNER_CTX);

    const content = result.files![0].attachment.toString();
    expect(content).toContain('<SystemPrompt>');
    expect(content).toContain('</SystemPrompt>');
    expect(content).toContain('<persona>');
  });

  it('should handle missing system message', () => {
    const payload = createMockPayload();
    payload.assembledPrompt.messages = [{ role: 'user', content: 'Hello' }];
    const result = buildSystemPromptView(payload, 'req-123', OWNER_CTX);

    const content = result.files![0].attachment.toString();
    expect(content).toContain('No system message found');
  });
});

describe('buildReasoningView', () => {
  it('should show "no reasoning" message when thinkingContent is null', () => {
    const payload = createMockPayload();
    const result = buildReasoningView(payload, 'req-123', OWNER_CTX);

    expect(result.content).toContain('No reasoning content captured');
    expect(result.files).toBeUndefined();
    expect(result.flags).toBe(MessageFlags.Ephemeral);
  });

  it('should show "no reasoning" for empty string', () => {
    const payload = createMockPayload();
    payload.postProcessing.thinkingContent = '';
    const result = buildReasoningView(payload, 'req-123', OWNER_CTX);

    expect(result.content).toContain('No reasoning content captured');
  });

  it('should return inline chunked text for short reasoning', () => {
    const payload = createMockPayload();
    payload.postProcessing.thinkingContent = 'The user asked about castles...';
    const result = buildReasoningView(payload, 'req-123', OWNER_CTX);

    expect(result.chunkedText!.text).toContain('## Reasoning');
    expect(result.chunkedText!.text).toContain('castles');
    expect(result.files).toBeUndefined();
  });

  it('should return inline chunked text (never a file) for long reasoning', () => {
    const payload = createMockPayload();
    payload.postProcessing.thinkingContent = 'x'.repeat(2500);
    const result = buildReasoningView(payload, 'req-123', OWNER_CTX);

    expect(result.files).toBeUndefined();
    expect(result.chunkedText!.text).toContain('x'.repeat(2500));
    expect(result.chunkedText!.continuedHeader).toContain('reasoning continued');
    // Owner decision: reading text must never require a download — the cap is
    // an outlier guard, so pin it rather than letting it silently drop.
    expect(result.chunkedText!.maxChunks).toBe(10);
  });

  it('should neutralize triple-backtick runs so an unclosed fence in reasoning cannot break the chunked text', () => {
    const payload = createMockPayload();
    payload.postProcessing.thinkingContent = 'look: ```js\nunclosed fence';
    const result = buildReasoningView(payload, 'req-123', OWNER_CTX);

    // Zero-width spaces break up the run (escapeFenceBreaks); the raw
    // three-backtick sequence must not survive into the chunked text. The
    // zero-width spaces are written as explicit escapes because the character
    // is invisible in source.
    expect(result.chunkedText!.text).not.toContain('```');
    expect(result.chunkedText!.text).toContain('`\u200b`\u200b`js');
    expect(result.chunkedText!.text).toContain('unclosed fence');
  });
});

describe('buildMemoryInspectorView', () => {
  it('should return an embed with no file attachment', () => {
    const payload = createMockPayload();
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    expect(result.files).toBeUndefined();
    expect(result.embeds![0].data.title).toBe('🧠 Memory Inspector');
    expect(result.embeds![0].data.color).toBe(DISCORD_COLORS.BLURPLE);
  });

  it('should include search query and fresh mode status', () => {
    const payload = createMockPayload();
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toContain('"hello"');
    expect(desc).toContain('**Memories skipped:** No');
  });

  it('reports memories skipped Yes for a Stranger turn whose fresh flag is false', () => {
    const payload = createMockPayload();
    payload.meta.turnMode = { usesPast: false, leavesTrace: false, knowsYou: false };
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toContain('**Memories skipped:** Yes');
  });

  it('places the turn-mode line directly under the search query line', () => {
    const payload = createMockPayload();
    payload.meta.turnMode = { usesPast: false, leavesTrace: true, knowsYou: false };
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    const lines = (result.embeds![0].data.description ?? '').split('\n');
    const queryIndex = lines.findIndex(line => line.includes('**Search Query:**'));
    expect(queryIndex).toBeGreaterThanOrEqual(0);
    expect(lines.slice(queryIndex + 1, queryIndex + 4)).toEqual([
      '**Uses the past:** No',
      '**Leaves a trace:** Yes',
      '**Knows the person:** No',
    ]);
  });

  it('renders the search query line with no turn-mode line for an old entry', () => {
    const payload = createMockPayload();
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).not.toContain('Uses the past');
    expect(desc).toContain('**Search Query:**');
    expect(desc).toContain('**Memories skipped:** No');
  });

  it('should include memory table with scores and status', () => {
    const payload = createMockPayload();
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toContain('0.95');
    expect(desc).toMatch(/0\.95\s+✓/);
    expect(desc).toContain('0.52');
    expect(desc).toMatch(/0\.52\s+✗/);
  });

  it('should show message when no memories found', () => {
    const payload = createMockPayload();
    payload.memoryRetrieval.memoriesFound = [];
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    expect(result.embeds![0].data.description ?? '').toContain('No memories retrieved');
  });

  it('should collapse whitespace and truncate long previews to the row budget', () => {
    const payload = createMockPayload();
    payload.memoryRetrieval.memoriesFound = [
      {
        id: 'mem-1',
        score: 0.9,
        preview: 'line one\nline\ttwo  ' + 'y'.repeat(80),
        includedInPrompt: true,
      },
    ];
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    // Newlines/tabs collapse to single spaces so one memory = one table row
    expect(desc).toContain('line one line');
    expect(desc).not.toContain('line one\nline');
    // 26-char row budget with ellipsis (mobile embed width)
    expect(desc).toContain('…');
    expect(desc).not.toContain('y'.repeat(80));
  });

  it('neutralizes embedded triple-backticks so previews cannot close the fence', () => {
    // Discord closes a fence at ANY ``` occurrence (not just line start) —
    // a pasted code block in a memory must not spill the table out of it.
    const payload = createMockPayload();
    payload.memoryRetrieval.memoriesFound = [
      { id: 'mem-1', score: 0.9, preview: 'pasted ```js x``` code', includedInPrompt: true },
    ];
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    // Only the table's own fence pair survives as raw triple-backticks
    expect(desc.match(/```/g)).toHaveLength(2);
    // Preview truncates to 26 chars, so only the leading backtick run survives
    expect(desc.replace(/\u200b/g, '')).toContain('```js x``');
  });

  it('should show the Not-set sentinel for null search query', () => {
    const payload = createMockPayload();
    payload.inputProcessing.searchQuery = null;
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    expect(result.embeds![0].data.description ?? '').toContain('_Not set_');
  });

  it('trims table rows from the tail when content would exceed one message', () => {
    const payload = createMockPayload();
    payload.memoryRetrieval.memoriesFound = Array.from({ length: 150 }, (_, i) => ({
      id: `mem-${i}`,
      score: 0.9,
      preview: `row ${i} ` + 'z'.repeat(50),
      includedInPrompt: true,
    }));
    const result = buildMemoryInspectorView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc.length).toBeLessThanOrEqual(3900);
    expect(desc).toContain('rows trimmed to fit');
    // The token-budget summary lives in the Retrieved field — immune to the trim
    const retrieved = result.embeds![0].data.fields?.find(f => f.name === 'Retrieved');
    expect(retrieved?.value).toContain('1000 tokens allocated');
    // Fence stays balanced (one open, one close)
    expect(desc.match(/```/g)).toHaveLength(2);
    // Filter buttons survive the trim — the view stays interactive
    expect(result.components).toHaveLength(1);
  });

  describe('filter / sort / Top-N state', () => {
    function memoryPayload() {
      const payload = createMockPayload();
      payload.memoryRetrieval.memoriesFound = [
        { id: 'm1', score: 0.9, preview: 'p1', includedInPrompt: true },
        { id: 'm2', score: 0.8, preview: 'p2', includedInPrompt: false },
        { id: 'm3', score: 0.7, preview: 'p3', includedInPrompt: true },
        { id: 'm4', score: 0.6, preview: 'p4', includedInPrompt: false },
        { id: 'm5', score: 0.5, preview: 'p5', includedInPrompt: true },
      ];
      return payload;
    }

    it('default state matches existing behavior (regression)', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', OWNER_CTX);
      const text = result.embeds![0].data.description ?? '';
      // All 5 rows shown
      expect(text).toContain('p1');
      expect(text).toContain('p5');
      const retrieved = result.embeds![0].data.fields?.find(f => f.name === 'Retrieved');
      expect(retrieved?.value).toContain('5 total');
      expect(retrieved?.value).toContain('showing 5');
    });

    it('returns 5-button component row', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', OWNER_CTX);
      expect(result.components).toHaveLength(1);
      expect(result.components![0].components).toHaveLength(5);
    });

    it('omits filter buttons and state line when there are no retrieved memories', () => {
      const payload = memoryPayload();
      payload.memoryRetrieval.memoriesFound = [];
      const result = buildMemoryInspectorView(payload, 'req-1', OWNER_CTX);
      const text = result.embeds![0].data.description ?? '';

      expect(result.components).toEqual([]);
      // State annotation should not appear — there's nothing to filter
      expect(text).not.toContain('**Filter:**');
      expect(text).toContain('No memories retrieved');
    });

    it('filter=included shows only included rows', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', OWNER_CTX, {
        filter: 'included',
        topN: 0,
        sort: 'score-desc',
      });
      const text = result.embeds![0].data.description ?? '';
      expect(text).toContain('p1');
      expect(text).not.toContain('p2');
      expect(text).toContain('p3');
      expect(text).not.toContain('p4');
      expect(text).toContain('p5');
    });

    it('filter=dropped shows only dropped rows', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', OWNER_CTX, {
        filter: 'dropped',
        topN: 0,
        sort: 'score-desc',
      });
      const text = result.embeds![0].data.description ?? '';
      expect(text).not.toContain('p1');
      expect(text).toContain('p2');
      expect(text).not.toContain('p3');
      expect(text).toContain('p4');
      expect(text).not.toContain('p5');
    });

    it('topN=5 covers all 5 fixture rows', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', OWNER_CTX, {
        filter: 'all',
        topN: 5,
        sort: 'score-desc',
      });
      const retrieved = result.embeds![0].data.fields?.find(f => f.name === 'Retrieved');
      expect(retrieved?.value).toContain('showing 5');
    });

    it('sort=score-asc puts lowest score first', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', OWNER_CTX, {
        filter: 'all',
        topN: 0,
        sort: 'score-asc',
      });
      const text = result.embeds![0].data.description ?? '';
      // First row index is 1, lowest-scored memory (p5 with 0.50) should be there
      const firstRowMatch = text.match(/^ 1 (\d+\.\d+) /m);
      expect(firstRowMatch?.[1]).toBe('0.50');
    });

    it('sort=included-first groups included rows above dropped', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', OWNER_CTX, {
        filter: 'all',
        topN: 0,
        sort: 'included-first',
      });
      const text = result.embeds![0].data.description ?? '';
      const p1Idx = text.indexOf('p1'); // included
      const p3Idx = text.indexOf('p3'); // included
      const p5Idx = text.indexOf('p5'); // included
      const p2Idx = text.indexOf('p2'); // dropped
      const p4Idx = text.indexOf('p4'); // dropped
      // All included rows appear before any dropped row
      expect(Math.max(p1Idx, p3Idx, p5Idx)).toBeLessThan(Math.min(p2Idx, p4Idx));
    });

    it('combined filter + topN + sort: included + topN=5 + score-asc', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', OWNER_CTX, {
        filter: 'included',
        topN: 5,
        sort: 'score-asc',
      });
      const text = result.embeds![0].data.description ?? '';
      // Included memories sorted by ascending score: p5 (0.5), p3 (0.7), p1 (0.9)
      // topN=5 covers all 3
      const p5Idx = text.indexOf('p5');
      const p3Idx = text.indexOf('p3');
      const p1Idx = text.indexOf('p1');
      expect(p5Idx).toBeLessThan(p3Idx);
      expect(p3Idx).toBeLessThan(p1Idx);
    });

    it('empty result after filtering shows "no memories match" message', () => {
      const payload = memoryPayload();
      // All memories are included, so filter=dropped → empty
      payload.memoryRetrieval.memoriesFound = payload.memoryRetrieval.memoriesFound.map(m => ({
        ...m,
        includedInPrompt: true,
      }));
      const result = buildMemoryInspectorView(payload, 'req-1', OWNER_CTX, {
        filter: 'dropped',
        topN: 0,
        sort: 'score-desc',
      });
      const text = result.embeds![0].data.description ?? '';
      expect(text).toContain('No memories match filter');
    });

    it('non-owner with filter applied still redacts previews', () => {
      const result = buildMemoryInspectorView(memoryPayload(), 'req-1', NON_OWNER_CTX, {
        filter: 'included',
        topN: 0,
        sort: 'score-desc',
      });
      const text = result.embeds![0].data.description ?? '';
      expect(text).toContain('[REDACTED]');
      expect(text).not.toContain('p1');
      expect(text).not.toContain('p3');
    });
  });

  describe('drop attribution', () => {
    it('attributes all drops to dedup when the budget manager dropped none', () => {
      const payload = createMockPayload();
      payload.memoryRetrieval.memoriesFound = Array.from({ length: 3 }, (_, i) => ({
        id: `mem-${i}`,
        score: 0.9,
        preview: `p${i}`,
        includedInPrompt: false,
      }));
      payload.tokenBudget.memoriesDropped = 0;
      const result = buildMemoryInspectorView(payload, 'req-1', OWNER_CTX);
      const retrieved = result.embeds![0].data.fields?.find(f => f.name === 'Retrieved');
      expect(retrieved?.value).toContain('0 dropped for budget · 3 already in history');
    });

    it('attributes all drops to budget when the dedup gap is zero', () => {
      const payload = createMockPayload();
      payload.memoryRetrieval.memoriesFound = Array.from({ length: 3 }, (_, i) => ({
        id: `mem-${i}`,
        score: 0.9,
        preview: `p${i}`,
        includedInPrompt: false,
      }));
      payload.tokenBudget.memoriesDropped = 3;
      const result = buildMemoryInspectorView(payload, 'req-1', OWNER_CTX);
      const retrieved = result.embeds![0].data.fields?.find(f => f.name === 'Retrieved');
      expect(retrieved?.value).toContain('3 dropped for budget · 0 already in history');
    });

    it('splits drops between budget and dedup when both contribute', () => {
      const payload = createMockPayload();
      payload.memoryRetrieval.memoriesFound = [
        { id: 'mem-0', score: 0.9, preview: 'p0', includedInPrompt: true },
        { id: 'mem-1', score: 0.9, preview: 'p1', includedInPrompt: false },
        { id: 'mem-2', score: 0.9, preview: 'p2', includedInPrompt: false },
        { id: 'mem-3', score: 0.9, preview: 'p3', includedInPrompt: false },
      ];
      payload.tokenBudget.memoriesDropped = 2;
      const result = buildMemoryInspectorView(payload, 'req-1', OWNER_CTX);
      const retrieved = result.embeds![0].data.fields?.find(f => f.name === 'Retrieved');
      expect(retrieved?.value).toContain('2 dropped for budget · 1 already in history');
    });

    it('clamps the dedup count at zero when the payload reports more budget drops than the gap allows', () => {
      const payload = createMockPayload();
      payload.memoryRetrieval.memoriesFound = Array.from({ length: 2 }, (_, i) => ({
        id: `mem-${i}`,
        score: 0.9,
        preview: `p${i}`,
        includedInPrompt: false,
      }));
      payload.tokenBudget.memoriesDropped = 5;
      const result = buildMemoryInspectorView(payload, 'req-1', OWNER_CTX);
      const retrieved = result.embeds![0].data.fields?.find(f => f.name === 'Retrieved');
      expect(retrieved?.value).toContain('5 dropped for budget · 0 already in history');
    });
  });
});

describe('buildTokenBudgetView', () => {
  /** Pull the Notes field value off the embed (empty string when absent) */
  function notesOf(result: ReturnType<typeof buildTokenBudgetView>): string {
    const field = result.embeds![0].data.fields?.find(f => f.name === 'Notes');
    return field?.value ?? '';
  }

  it('should return an embed with no file attachment', () => {
    const payload = createMockPayload();
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    expect(result.files).toBeUndefined();
    expect(result.embeds).toHaveLength(1);
    expect(result.embeds![0].data.title).toBe('\u{1F4CA} Token Budget');
  });

  it('should include context window size and a bar per allocation', () => {
    const payload = createMockPayload();
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toContain('128,000');
    expect(desc).toContain('System');
    expect(desc).toContain('Memory');
    expect(desc).toContain('History');
    expect(desc).toContain('Free');
    expect(desc).toContain('\u2588'); // at least one filled bar segment
  });

  it('should warn in Notes when history > 70% — color stays BLURPLE (design system)', () => {
    const payload = createMockPayload();
    // 92000 / 128000 = 71.9%
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    expect(notesOf(result)).toContain('over 70%');
    // Color encodes surface kind, never state — the ⚠️ note carries the signal
    expect(result.embeds![0].data.color).toBe(DISCORD_COLORS.BLURPLE);
  });

  it('should use the default color when history is under the warning threshold', () => {
    const payload = createMockPayload();
    payload.tokenBudget.historyTokensUsed = 10000;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    expect(notesOf(result)).not.toContain('over 70%');
    expect(result.embeds![0].data.color).toBe(DISCORD_COLORS.BLURPLE);
  });

  it('should show dropped counts in Notes', () => {
    const payload = createMockPayload();
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const notes = notesOf(result);
    expect(notes).toContain('1 memories');
    expect(notes).toContain('5 history messages');
  });

  it('should not show the dropped line when nothing was dropped', () => {
    const payload = createMockPayload();
    payload.tokenBudget.memoriesDropped = 0;
    payload.tokenBudget.historyMessagesDropped = 0;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    expect(notesOf(result)).not.toContain('Dropped for budget');
  });

  it('gives facts their own bar, subtracted out of System (no double-count)', () => {
    const payload = createMockPayload();
    payload.tokenBudget.factTokensUsed = 1000;
    payload.tokenBudget.factsIncluded = 4;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    // System renders 4000 - 1000 = 3,000; Facts renders its own 1,000
    expect(desc).toMatch(/^System.*3,000$/m);
    expect(desc).toMatch(/^Facts.*1,000$/m);
    expect(notesOf(result)).toContain('Facts: 4 included in the prompt');
  });

  it('lists dropped facts alongside the other budget drops', () => {
    const payload = createMockPayload();
    payload.tokenBudget.factTokensUsed = 500;
    payload.tokenBudget.factsIncluded = 2;
    payload.tokenBudget.factsDropped = 7;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    expect(notesOf(result)).toContain('7 facts');
  });

  it('renders the tier-restructured chart: Message row, System NOT fact-subtracted', () => {
    // NEW logs carry currentMessageTokens (the volatile prefix + turn). Facts
    // and memories live INSIDE that container now — System stays whole, the
    // Message row shows current minus the facts/memory shares, and the total
    // accounts for the current message instead of memory alone.
    const payload = createMockPayload();
    payload.tokenBudget.factTokensUsed = 1000;
    payload.tokenBudget.factsIncluded = 4;
    payload.tokenBudget.memoryTokensUsed = 2000;
    payload.tokenBudget.currentMessageTokens = 5000;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    // System renders its full 4,000 — no subtraction on the new semantics
    expect(desc).toMatch(/^System.*4,000$/m);
    // Message = 5000 - 2000 memory - 1000 facts = 2,000
    expect(desc).toMatch(/^Message.*2,000$/m);
    expect(desc).toMatch(/^Facts.*1,000$/m);
    expect(desc).toMatch(/^Memory.*2,000$/m);
  });

  it('accounts the whole current message in the total on tier-restructured logs', () => {
    const payload = createMockPayload();
    payload.tokenBudget.contextWindowSize = 100000;
    payload.tokenBudget.systemPromptTokens = 10000;
    payload.tokenBudget.currentMessageTokens = 20000;
    payload.tokenBudget.memoryTokensUsed = 5000;
    payload.tokenBudget.historyTokensUsed = 30000;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    // Free = 100000 - (10000 system + 20000 current + 30000 history) = 40,000.
    // Memory is INSIDE current — the legacy formula would have read 55,000.
    expect(desc).toMatch(/^Free.*40,000$/m);
  });

  it('renders the legacy chart (no Facts row) for logs predating fact accounting', () => {
    const payload = createMockPayload();
    // factTokensUsed / factsIncluded / factsDropped intentionally undefined
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).not.toMatch(/^Facts/m);
    expect(desc).toMatch(/^System.*4,000$/m);
    expect(notesOf(result)).not.toContain('Facts:');
  });

  it('renders the cross-channel line when crossChannelMessagesIncluded is set', () => {
    const payload = createMockPayload();
    payload.tokenBudget.crossChannelMessagesIncluded = 3;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    expect(notesOf(result)).toContain('Cross-channel: 3 msgs included from other channels');
  });

  it('renders "0 msgs" when cross-channel was enabled but produced no eligible messages', () => {
    // The exact silent-skip case the diagnostic exists to surface — this test
    // pins the empty-but-enabled visibility so a future refactor that
    // collapses 0 to undefined re-introduces the gap loudly.
    const payload = createMockPayload();
    payload.tokenBudget.crossChannelMessagesIncluded = 0;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    expect(notesOf(result)).toContain('Cross-channel: 0 msgs included from other channels');
  });

  it('omits the cross-channel line when the feature was disabled this turn', () => {
    const payload = createMockPayload();
    // crossChannelMessagesIncluded intentionally undefined
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    expect(notesOf(result)).not.toContain('Cross-channel:');
  });

  it('does not render voice attribution (moved to its own view)', () => {
    const payload = createMockPayload();
    payload.tokenBudget.ttsProviderUsed = 'mistral';
    payload.tokenBudget.ttsUsedFallback = true;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).not.toContain('mistral');
    expect(notesOf(result)).not.toContain('mistral');
  });

  it('omits bars, percentages, Free row, and >70% note when context window is unknown (legacy payload)', () => {
    const payload = createMockPayload();
    payload.tokenBudget.contextWindowSize = 0;
    payload.tokenBudget.systemPromptTokens = 40;
    payload.tokenBudget.memoryTokensUsed = 10;
    payload.tokenBudget.historyTokensUsed = 100;
    payload.tokenBudget.crossChannelMessagesIncluded = 2;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toBe(
      [
        '**Context window:** unknown',
        '```',
        'System        40',
        'Memory        10',
        'History      100',
        '```',
      ].join('\n')
    );
    expect(desc).not.toContain('%');
    expect(desc).not.toContain('█');
    expect(desc).not.toContain('░');
    expect(desc).not.toContain('Free');

    const notes = notesOf(result);
    expect(notes).not.toContain('over 70%');
    expect(notes).toContain('Cross-channel: 2 msgs included from other channels');
    expect(notes).toContain('Dropped for budget: 1 memories, 5 history messages');
  });

  it('omits bars, percentages, Free row, and >70% note when context window is unknown (tier-restructured payload)', () => {
    const payload = createMockPayload();
    payload.tokenBudget.contextWindowSize = 0;
    payload.tokenBudget.systemPromptTokens = 40;
    payload.tokenBudget.currentMessageTokens = 50;
    payload.tokenBudget.factTokensUsed = 10;
    payload.tokenBudget.factsIncluded = 4;
    payload.tokenBudget.memoryTokensUsed = 20;
    payload.tokenBudget.historyTokensUsed = 100;
    payload.tokenBudget.crossChannelMessagesIncluded = 3;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toBe(
      [
        '**Context window:** unknown',
        '```',
        'System        40',
        'Message       20',
        'Facts         10',
        'Memory        20',
        'History      100',
        '```',
      ].join('\n')
    );
    expect(desc).not.toContain('%');
    expect(desc).not.toContain('█');
    expect(desc).not.toContain('░');
    expect(desc).not.toContain('Free');

    const notes = notesOf(result);
    expect(notes).not.toContain('over 70%');
    expect(notes).toContain('Cross-channel: 3 msgs included from other channels');
    expect(notes).toContain('Facts: 4 included in the prompt');
    expect(notes).toContain('Dropped for budget: 1 memories, 5 history messages');
  });

  it('formats comma-separated counts safely for realistic token sizes when context window is unknown', () => {
    const payload = createMockPayload();
    payload.tokenBudget.contextWindowSize = 0;
    payload.tokenBudget.systemPromptTokens = 6410;
    payload.tokenBudget.memoryTokensUsed = 1000;
    payload.tokenBudget.historyTokensUsed = 92000;
    const result = buildTokenBudgetView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toBe(
      [
        '**Context window:** unknown',
        '```',
        'System     6,410',
        'Memory     1,000',
        'History   92,000',
        '```',
      ].join('\n')
    );
    expect(notesOf(result)).not.toContain('over 70%');
  });
});

describe('buildVoiceAttributionView', () => {
  it('reports no voice activity when neither TTS nor a transcript is present', () => {
    const payload = createMockPayload();
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    expect(result.embeds![0].data.description ?? '').toContain('No voice activity');
    expect(result.embeds![0].data.title).toBe('🎤 Voice Attribution');
  });

  it('renders the TTS provider without a fallback suffix when no fallback fired', () => {
    const payload = createMockPayload();
    payload.tokenBudget.ttsProviderUsed = 'mistral';
    payload.tokenBudget.ttsUsedFallback = false;
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    const tts = result.embeds![0].data.fields?.find(f => f.name === 'TTS provider');
    expect(tts?.value).toBe('mistral');
  });

  it('annotates "(via fallback)" when the dispatcher fell through', () => {
    // Regression contract for the silent-fallback misattribution class —
    // user configures Mistral, Mistral fails, voice-engine produces audio,
    // diagnostic UI must surface the divergence so the user can tell.
    const payload = createMockPayload();
    payload.tokenBudget.ttsProviderUsed = 'self-hosted';
    payload.tokenBudget.ttsUsedFallback = true;
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    const tts = result.embeds![0].data.fields?.find(f => f.name === 'TTS provider');
    expect(tts?.value).toBe('self-hosted _(via fallback)_');
  });

  it('omits the "(via fallback)" suffix when ttsUsedFallback is undefined', () => {
    // The renderer uses strict `=== true` so undefined renders the bare line.
    // Pipeline always sets the two fields together, but pinning the strict
    // check here guards against a future contributor flipping to a truthy
    // comparison that would render "(via fallback)" on undefined.
    const payload = createMockPayload();
    payload.tokenBudget.ttsProviderUsed = 'mistral';
    payload.tokenBudget.ttsUsedFallback = undefined;
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    const tts = result.embeds![0].data.fields?.find(f => f.name === 'TTS provider');
    expect(tts?.value).toBe('mistral');
  });

  it('renders the voice transcript as a blockquote', () => {
    const payload = createMockPayload();
    payload.inputProcessing.voiceTranscript = 'hello from a voice note';
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toContain('**Voice transcript:**');
    expect(desc).toContain('> hello from a voice note');
  });

  it('quotes every line of a multi-line transcript', () => {
    // Discord drops unprefixed continuation lines out of a blockquote
    const payload = createMockPayload();
    payload.inputProcessing.voiceTranscript = 'first line\nsecond line';
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toContain('> first line\n> second line');
  });

  it('caps the QUOTED transcript length (per-line overhead counts)', () => {
    // Many short lines: raw text under any naive cap, but '> ' per line
    // inflates the quoted body past the 4096 embed-description limit.
    const payload = createMockPayload();
    payload.inputProcessing.voiceTranscript = Array.from({ length: 1500 }, () => 'a').join('\n');
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc.length).toBeLessThanOrEqual(4096);
    expect(desc).toContain('truncated — full transcript in Full JSON');
  });

  it('neutralizes triple-backticks in the transcript (content-derived text)', () => {
    const payload = createMockPayload();
    payload.inputProcessing.voiceTranscript = 'said ```rm -rf``` out loud';
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc.match(/```/g)).toBeNull();
    expect(desc.replace(/\u200b/g, '')).toContain('```rm -rf```');
  });

  it('renders transcript-only requests (voice input, no TTS reply)', () => {
    const payload = createMockPayload();
    payload.inputProcessing.voiceTranscript = 'transcript only';
    // ttsProviderUsed intentionally undefined
    const result = buildVoiceAttributionView(payload, 'req-123', OWNER_CTX);

    const desc = result.embeds![0].data.description ?? '';
    expect(desc).toContain('> transcript only');
    expect(result.embeds![0].data.fields ?? []).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Non-owner redaction paths
// ---------------------------------------------------------------------------

describe('non-owner redaction', () => {
  describe('buildFullJsonView', () => {
    it('redacts the system-prompt message body when canViewCharacter is false', () => {
      const payload = createMockPayload();
      const result = buildFullJsonView(payload, 'req-123', NON_OWNER_CTX);
      const parsed = JSON.parse(result.files![0].attachment.toString());
      const systemMsg = parsed.assembledPrompt.messages.find(
        (m: { role: string }) => m.role === 'system'
      );
      expect(systemMsg.content).toContain('REDACTED');
      expect(systemMsg.content).not.toContain('<persona>');
    });

    it('redacts memory previews when canViewCharacter is false', () => {
      const payload = createMockPayload();
      const result = buildFullJsonView(payload, 'req-123', NON_OWNER_CTX);
      const parsed = JSON.parse(result.files![0].attachment.toString());
      for (const memory of parsed.memoryRetrieval.memoriesFound) {
        expect(memory.preview).toBe('[REDACTED]');
      }
    });

    it('preserves user/assistant messages when canViewCharacter is false', () => {
      const payload = createMockPayload();
      const result = buildFullJsonView(payload, 'req-123', NON_OWNER_CTX);
      const parsed = JSON.parse(result.files![0].attachment.toString());
      const userMsg = parsed.assembledPrompt.messages.find(
        (m: { role: string }) => m.role === 'user'
      );
      expect(userMsg.content).toBe('Hello, how are you?');
    });

    it('strips systemPromptSections when canViewCharacter is false', () => {
      // The per-section map is a structural fingerprint of the character's
      // prompt — the Cache view gates it, so the full download must too.
      const payload = createMockPayload();
      payload.assembledPrompt.systemPromptSections = [
        { id: 'system_identity', tier: 'S0', chars: 600, offset: 0 },
      ];
      const result = buildFullJsonView(payload, 'req-123', NON_OWNER_CTX);
      const parsed = JSON.parse(result.files![0].attachment.toString());
      expect(parsed.assembledPrompt).not.toHaveProperty('systemPromptSections');
    });

    it('keeps systemPromptSections for the owner', () => {
      const payload = createMockPayload();
      payload.assembledPrompt.systemPromptSections = [
        { id: 'system_identity', tier: 'S0', chars: 600, offset: 0 },
      ];
      const result = buildFullJsonView(payload, 'req-123', OWNER_CTX);
      const parsed = JSON.parse(result.files![0].attachment.toString());
      expect(parsed.assembledPrompt.systemPromptSections).toHaveLength(1);
    });

    it('preserves memory IDs and scores when canViewCharacter is false', () => {
      const payload = createMockPayload();
      const result = buildFullJsonView(payload, 'req-123', NON_OWNER_CTX);
      const parsed = JSON.parse(result.files![0].attachment.toString());
      expect(parsed.memoryRetrieval.memoriesFound[0].id).toBe('mem-1');
      expect(parsed.memoryRetrieval.memoriesFound[0].score).toBe(0.95);
      expect(parsed.memoryRetrieval.memoriesFound[0].includedInPrompt).toBe(true);
    });
  });

  describe('buildCompactJsonView', () => {
    it('redacts memory previews when canViewCharacter is false', () => {
      const payload = createMockPayload();
      const result = buildCompactJsonView(payload, 'req-123', NON_OWNER_CTX);
      const parsed = JSON.parse(result.files![0].attachment.toString());
      for (const memory of parsed.memoryRetrieval.memoriesFound) {
        expect(memory.preview).toBe('[REDACTED]');
      }
    });

    it('keeps system-prompt summary intact when canViewCharacter is false (non-leaking)', () => {
      const payload = createMockPayload();
      const result = buildCompactJsonView(payload, 'req-123', NON_OWNER_CTX);
      const parsed = JSON.parse(result.files![0].attachment.toString());
      const systemMsg = parsed.assembledPrompt.messages.find(
        (m: { role: string }) => m.role === 'system'
      );
      // System prompt gets the same length-summary as for owners — the actual
      // content was never exposed in compact form anyway, just its length.
      expect(systemMsg.content).toMatch(/\[system prompt: \d+ chars\]/);
    });
  });

  describe('buildSystemPromptView', () => {
    it('returns the 🔒 affordance message instead of XML when canViewCharacter is false', () => {
      const payload = createMockPayload();
      const result = buildSystemPromptView(payload, 'req-123', NON_OWNER_CTX);
      expect(result.content).toContain('🔒');
      expect(result.content).toContain('Character card hidden');
      expect(result.files).toBeUndefined();
      // No `flags` field — editReply cannot change ephemeral state set on the
      // initial defer, so the lock affordance relies on the /inspect command
      // itself having deferred ephemeral.
      expect(result.flags).toBeUndefined();
    });

    it('does NOT include any of the system prompt content when canViewCharacter is false', () => {
      const payload = createMockPayload();
      const result = buildSystemPromptView(payload, 'req-123', NON_OWNER_CTX);
      expect(result.content).not.toContain('<persona>');
      expect(result.content).not.toContain('You are helpful');
    });
  });

  describe('buildMemoryInspectorView', () => {
    it('redacts memory previews while keeping IDs/scores/inclusion visible', () => {
      const payload = createMockPayload();
      const result = buildMemoryInspectorView(payload, 'req-123', NON_OWNER_CTX);
      const content = result.embeds![0].data.description ?? '';
      // Each memory row contains [REDACTED] in the preview column
      expect(content).toContain('[REDACTED]');
      // Score and status remain
      expect(content).toContain('0.95');
      expect(content).toMatch(/0\.95\s+✓/);
      // Banner explaining the redaction
      expect(content).toContain('🔒');
      expect(content).toContain('redacted');
    });

    it('does not show memory preview text when canViewCharacter is false', () => {
      const payload = createMockPayload();
      const result = buildMemoryInspectorView(payload, 'req-123', NON_OWNER_CTX);
      const content = result.embeds![0].data.description ?? '';
      expect(content).not.toContain('Memory preview text');
      expect(content).not.toContain('Low score memory');
    });
  });

  describe('buildReasoningView', () => {
    it('shows reasoning content even when canViewCharacter is false (per project decision)', () => {
      const payload = createMockPayload();
      payload.postProcessing.thinkingContent = 'I considered the user request and decided to...';
      const result = buildReasoningView(payload, 'req-123', NON_OWNER_CTX);
      expect(result.chunkedText!.text).toContain('considered the user request');
    });
  });

  describe('buildTokenBudgetView', () => {
    it('shows full token-budget breakdown even when canViewCharacter is false (purely numeric)', () => {
      const payload = createMockPayload();
      const result = buildTokenBudgetView(payload, 'req-123', NON_OWNER_CTX);
      const desc = result.embeds![0].data.description ?? '';
      expect(desc).toContain('Context window:');
      expect(desc).toContain('System');
    });
  });

  describe('buildVoiceAttributionView', () => {
    it('renders TTS attribution for non-owners as well (no ownership gate)', () => {
      // Pins the intentional design: TTS provider attribution is a non-sensitive
      // numeric/categorical field, same class as the other token-budget lines,
      // so non-owners also see it. Without this assertion, a future contributor
      // could add an ownership gate to the TTS line and the test suite would
      // accept the change silently.
      const payload = createMockPayload();
      payload.tokenBudget.ttsProviderUsed = 'mistral';
      payload.tokenBudget.ttsUsedFallback = false;
      const result = buildVoiceAttributionView(payload, 'req-123', NON_OWNER_CTX);
      const tts = result.embeds![0].data.fields?.find(f => f.name === 'TTS provider');
      expect(tts?.value).toBe('mistral');
    });
  });
});

describe('owner-only sections in the JSON views', () => {
  const CARD_TEXT = 'CARD-SENTINEL-7c1e';
  const NOTE_TEXT = 'NOTE-SENTINEL-4b9d';
  const USER_TEXT = 'USER-OWN-TEXT hello there';
  const FACT_TEXT = 'FACT-SENTINEL likes tea';
  const DIGEST_TEXT = 'DIGEST-SENTINEL last few days';
  const REFERENCE_TEXT = 'REFERENCE-SENTINEL quoted line';
  const VISIBLE_TEXTS = [USER_TEXT, FACT_TEXT, DIGEST_TEXT, REFERENCE_TEXT];

  function createSectionPayload(): DiagnosticPayload {
    const content = [
      '<context>\n<datetime>now</datetime>\n</context>',
      `<facts usage="known_background_do_not_repeat">\n<fact>${FACT_TEXT}</fact>\n</facts>`,
      `<recent_days usage="continuity_do_not_recite">\n${DIGEST_TEXT}\n</recent_days>`,
      `<memory_archive usage="context_only_do_not_repeat">\n<historical_note>${NOTE_TEXT}</historical_note>\n</memory_archive>`,
      `<contextual_references>\n${REFERENCE_TEXT}\n</contextual_references>`,
      `<voice_anchor>\n<personality_tone>${CARD_TEXT}</personality_tone>\n</voice_anchor>`,
      USER_TEXT,
    ].join('\n\n');
    return createMockPayload({
      assembledPrompt: {
        messages: [
          { role: 'system', content: '<persona>You are helpful.</persona>' },
          { role: 'user', content },
        ],
        totalTokenEstimate: 100,
      },
    });
  }

  const builders = [
    ['Full JSON', buildFullJsonView],
    ['Compact JSON', buildCompactJsonView],
  ] as const;

  function render(build: (typeof builders)[number][1], ctx: ViewContext): string {
    const result = build(payloadForViewer(createSectionPayload(), ctx), 'req-123', ctx);
    return (result.files![0].attachment as Buffer).toString();
  }

  it.each(builders)(
    '%s hides owner-only sections from a viewer who cannot see the card',
    (_, b) => {
      const text = render(b, NON_OWNER_CTX);
      expect(text).not.toContain(CARD_TEXT);
      expect(text).not.toContain(NOTE_TEXT);
      for (const visible of VISIBLE_TEXTS) {
        expect(text).toContain(visible);
      }
    }
  );

  it.each(builders)('%s keeps every section for a character owner and the bot owner', (_, b) => {
    for (const ctx of [{ canViewCharacter: true, isBotOwner: false }, OWNER_CTX]) {
      const text = render(b, ctx);
      for (const expected of [CARD_TEXT, NOTE_TEXT, ...VISIBLE_TEXTS]) {
        expect(text).toContain(expected);
      }
    }
  });
});
