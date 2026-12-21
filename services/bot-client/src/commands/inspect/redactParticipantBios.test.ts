import { describe, it, expect } from 'vitest';
import type { DiagnosticPayload } from '@tzurot/common-types/types/diagnostic';
import {
  REDACTED_PARTICIPANT_BIO,
  redactOtherParticipantBiosInText,
  redactPayloadParticipantBios,
} from './redactParticipantBios.js';

function createMockPayload(
  messages: DiagnosticPayload['assembledPrompt']['messages']
): DiagnosticPayload {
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
      memoriesFound: [],
      freshModeEnabled: false,
    },
    tokenBudget: {
      contextWindowSize: 128000,
      systemPromptTokens: 4000,
      memoryTokensUsed: 1000,
      historyTokensUsed: 92000,
      memoriesDropped: 0,
      historyMessagesDropped: 0,
    },
    assembledPrompt: {
      messages,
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
  };
}

describe('redactOtherParticipantBiosInText', () => {
  it('returns empty and plain strings unchanged', () => {
    const viewerIds = new Set(['persona-viewer']);
    expect(redactOtherParticipantBiosInText('', viewerIds)).toBe('');
    const plain = 'Plain text with <participants> wrapper and no participant blocks.';
    expect(redactOtherParticipantBiosInText(plain, viewerIds)).toBe(plain);
  });

  it('redacts other participants while preserving the viewer persona and metadata elements', () => {
    const roster = [
      '<participants>',
      '<participant id="persona-viewer" active="true">',
      '<name>Viewer</name>',
      '<pronouns>they/them</pronouns>',
      '<timezone>America/New_York</timezone>',
      '<about source="user_input">In Viewer\'s own words: Viewer personal description.</about>',
      '</participant>',
      '<participant id="persona-other">',
      '<name>Alice</name>',
      '<pronouns>she/her</pronouns>',
      '<timezone>Europe/London</timezone>',
      '<guild_info color="#FF00FF" joined="2024-01-01">',
      '<roles><role>Member</role></roles>',
      '</guild_info>',
      '<about source="user_input">In Alice\'s own words: Alice private persona bio.</about>',
      '</participant>',
      '</participants>',
    ].join('\n');

    const result = redactOtherParticipantBiosInText(roster, new Set(['persona-viewer']));

    // Viewer's own persona description is preserved
    expect(result).toContain("In Viewer's own words: Viewer personal description.");
    // Other participant's <about> body is redacted while tags and sibling metadata remain
    expect(result).not.toContain('Alice private persona bio');
    expect(result).toContain(`<about source="user_input">${REDACTED_PARTICIPANT_BIO}</about>`);
    expect(result).toContain('<name>Alice</name>');
    expect(result).toContain('<pronouns>she/her</pronouns>');
    expect(result).toContain('<timezone>Europe/London</timezone>');
    expect(result).toContain('<guild_info color="#FF00FF" joined="2024-01-01">');
    expect(result).toContain('<roles><role>Member</role></roles>');
  });

  it('preserves all personas belonging to a viewer with multiple persona IDs', () => {
    const roster = [
      '<participant id="persona-v1"><name>One</name><about source="user_input">Bio one</about></participant>',
      '<participant id="persona-v2"><name>Two</name><about source="user_input">Bio two</about></participant>',
      '<participant id="persona-other"><name>Three</name><about source="user_input">Bio three</about></participant>',
    ].join('\n');

    const result = redactOtherParticipantBiosInText(roster, new Set(['persona-v1', 'persona-v2']));

    expect(result).toContain('Bio one');
    expect(result).toContain('Bio two');
    expect(result).not.toContain('Bio three');
    expect(result).toContain(`<about source="user_input">${REDACTED_PARTICIPANT_BIO}</about>`);
  });

  it('preserves sibling character_participant blocks untouched', () => {
    const roster = [
      '<participants>',
      '<participant id="persona-other">',
      '<name>Bob</name>',
      '<about source="user_input">Bob private bio.</about>',
      '</participant>',
      '<character_participant id="personality-kai">',
      '<name>Kai</name>',
      '<about source="generated_summary">Kai, a separate AI character in this conversation: Kai is a dry-witted archivist.</about>',
      '</character_participant>',
      '</participants>',
    ].join('\n');

    const result = redactOtherParticipantBiosInText(roster, new Set());

    expect(result).not.toContain('Bob private bio');
    expect(result).toContain(
      '<about source="generated_summary">Kai, a separate AI character in this conversation: Kai is a dry-witted archivist.</about>'
    );
  });

  it('recognizes id attribute when preceded by another attribute such as active="true"', () => {
    const input =
      '<participant active="true" id="persona-viewer"><name>Me</name><about source="user_input">My bio</about></participant>';

    expect(redactOtherParticipantBiosInText(input, new Set(['persona-viewer']))).toBe(input);
    expect(redactOtherParticipantBiosInText(input, new Set())).not.toContain('My bio');
  });

  it('does not treat data-id as id (fails closed)', () => {
    const input =
      '<participant data-id="persona-viewer"><name>Other</name><about source="user_input">Other bio</about></participant>';

    const result = redactOtherParticipantBiosInText(input, new Set(['persona-viewer']));
    expect(result).not.toContain('Other bio');
    expect(result).toContain(REDACTED_PARTICIPANT_BIO);
  });

  it('redacts when id attribute is absent, unquoted, malformed, or duplicated', () => {
    const viewerIds = new Set(['persona-viewer']);

    const missingId =
      '<participant><name>NoId</name><about source="user_input">Hidden bio 1</about></participant>';
    const unquotedId =
      '<participant id=persona-viewer><name>Unquoted</name><about source="user_input">Hidden bio 2</about></participant>';
    const unterminatedQuote =
      '<participant id="persona-viewer><name>Broken</name><about source="user_input">Hidden bio 3</about></participant>';
    const duplicateId =
      '<participant id="persona-viewer" id="persona-other"><name>Dup</name><about source="user_input">Hidden bio 4</about></participant>';
    const missingWhitespace =
      '<participant active="true"id="persona-viewer"><name>NoSpace</name><about source="user_input">Hidden bio 5</about></participant>';

    for (const sample of [
      missingId,
      unquotedId,
      unterminatedQuote,
      duplicateId,
      missingWhitespace,
    ]) {
      const result = redactOtherParticipantBiosInText(sample, viewerIds);
      expect(result).not.toContain('Hidden bio');
      expect(result).toContain(REDACTED_PARTICIPANT_BIO);
    }
  });

  it('fails closed when closing </about> is truncated inside a participant block', () => {
    const input =
      '<participant id="persona-other"><name>Alice</name><about source="user_input">Truncated private bio</participant>';

    const result = redactOtherParticipantBiosInText(input, new Set(['persona-viewer']));
    expect(result).toBe(
      `<participant id="persona-other"><name>Alice</name><about source="user_input">${REDACTED_PARTICIPANT_BIO}</participant>`
    );
  });

  it('fails closed when closing </participant> is absent through end-of-string', () => {
    const input =
      '<participant id="persona-other"><name>Alice</name><about source="user_input">Truncated bio to EOF';

    const result = redactOtherParticipantBiosInText(input, new Set(['persona-viewer']));
    expect(result).toBe(
      `<participant id="persona-other"><name>Alice</name><about source="user_input">${REDACTED_PARTICIPANT_BIO}`
    );
  });

  it('stops a truncated participant block at the next <participant opening tag', () => {
    const input = [
      '<participant id="persona-other"><name>Alice</name><about source="user_input">Truncated Alice bio',
      '<participant id="persona-viewer"><name>Me</name><about source="user_input">My own bio</about></participant>',
    ].join('\n');

    const result = redactOtherParticipantBiosInText(input, new Set(['persona-viewer']));
    expect(result).not.toContain('Truncated Alice bio');
    expect(result).toContain(REDACTED_PARTICIPANT_BIO);
    expect(result).toContain(
      '<participant id="persona-viewer"><name>Me</name><about source="user_input">My own bio</about></participant>'
    );
  });

  it('handles case-insensitive participant and about tags and bare <about> elements', () => {
    const input =
      '<PARTICIPANT ID="persona-other"><name>Case</name><ABOUT>Upper bio</ABOUT></PARTICIPANT>';

    const result = redactOtherParticipantBiosInText(input, new Set(['persona-viewer']));
    expect(result).toBe(
      `<PARTICIPANT ID="persona-other"><name>Case</name><ABOUT>${REDACTED_PARTICIPANT_BIO}</ABOUT></PARTICIPANT>`
    );
  });

  it('redacts the full bio when escaped tag entities appear inside <about>', () => {
    const input =
      '<participant id="persona-other"><name>Esc</name><about source="user_input">Part 1 &lt;/about&gt; &lt;/participant&gt; Part 2</about></participant>';

    const result = redactOtherParticipantBiosInText(input, new Set(['persona-viewer']));
    expect(result).toBe(
      `<participant id="persona-other"><name>Esc</name><about source="user_input">${REDACTED_PARTICIPANT_BIO}</about></participant>`
    );
  });

  it('preserves UTF-16 index alignment after Unicode case-expanding characters', () => {
    // U+0130 ('İ') expands to 2 code units under String.prototype.toLowerCase()
    const input =
      'İstanbul prefix\n<participant id="persona-other"><name>Deniz</name><about source="user_input">Deniz private bio</about></participant>';

    const result = redactOtherParticipantBiosInText(input, new Set());
    expect(result).toBe(
      `İstanbul prefix\n<participant id="persona-other"><name>Deniz</name><about source="user_input">${REDACTED_PARTICIPANT_BIO}</about></participant>`
    );
  });

  it('redacts multiple <about> tags and empty <about> tags in one participant block', () => {
    const input =
      '<participant id="persona-other"><name>Multi</name><about></about><about source="user_input">Second bio</about></participant>';

    const result = redactOtherParticipantBiosInText(input, new Set());
    expect(result).toBe(
      `<participant id="persona-other"><name>Multi</name><about>${REDACTED_PARTICIPANT_BIO}</about><about source="user_input">${REDACTED_PARTICIPANT_BIO}</about></participant>`
    );
  });

  it('leaves participant blocks without <about> and self-closing participant tags intact', () => {
    const input = [
      '<participant id="persona-other" />',
      '<participant id="persona-other-2"><name>NoBio</name></participant>',
      '<character_participant id="char-1"><name>Kai</name><about source="generated_summary">Kai bio</about></character_participant>',
    ].join('\n');

    expect(redactOtherParticipantBiosInText(input, new Set())).toBe(input);
  });
});

describe('redactPayloadParticipantBios', () => {
  it('redacts other participants in system and user messages without mutating input', () => {
    const systemRoster =
      '<participants><participant id="persona-other"><name>Alice</name><about source="user_input">System-message Alice bio</about></participant></participants>';
    const userRoster =
      '<participants><participant id="persona-viewer"><name>Me</name><about source="user_input">My own bio</about></participant><participant id="persona-other-2"><name>Bob</name><about source="user_input">User-message Bob bio</about></participant></participants>';

    const payload = createMockPayload([
      { role: 'system', content: systemRoster },
      { role: 'user', content: userRoster },
      { role: 'assistant', content: 'Hello everyone!' },
    ]);

    const result = redactPayloadParticipantBios(payload, new Set(['persona-viewer']));

    expect(result.assembledPrompt.messages[0].content).not.toContain('System-message Alice bio');
    expect(result.assembledPrompt.messages[0].content).toContain(REDACTED_PARTICIPANT_BIO);

    expect(result.assembledPrompt.messages[1].content).toContain('My own bio');
    expect(result.assembledPrompt.messages[1].content).not.toContain('User-message Bob bio');
    expect(result.assembledPrompt.messages[1].content).toContain(REDACTED_PARTICIPANT_BIO);

    expect(result.assembledPrompt.messages[2].content).toBe('Hello everyone!');

    // Original payload was not mutated
    expect(payload.assembledPrompt.messages[0].content).toContain('System-message Alice bio');
    expect(payload.assembledPrompt.messages[1].content).toContain('User-message Bob bio');
  });

  it('returns the payload unchanged when assembledPrompt is absent', () => {
    const partial = {
      meta: {},
      postProcessing: { thinkingContent: 'trace' },
    } as unknown as DiagnosticPayload;

    expect(redactPayloadParticipantBios(partial, new Set())).toBe(partial);
  });
});
