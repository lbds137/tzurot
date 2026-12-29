/**
 * Unit tests for pure quote-extraction and text-matching helpers.
 * Covers `extractQuotedReferences`, `buildNeedles`, and `cutQuotedTextFromExchange`
 * including exact boundary conditions and F3 trailing-block disambiguation.
 */

import { describe, it, expect } from 'vitest';
import {
  buildNeedles,
  cutQuotedTextFromExchange,
  extractQuotedReferences,
  extractQuotedReferencesByAuthor,
} from './quoteTextMatch.js';

describe('extractQuotedReferences', () => {
  const deletedIds = new Set(['d-1', 'd-2']);

  it('returns empty array for null, undefined, primitive, missing, or non-array metadata', () => {
    expect(extractQuotedReferences(null, deletedIds)).toEqual([]);
    expect(extractQuotedReferences(undefined, deletedIds)).toEqual([]);
    expect(extractQuotedReferences('not-an-object', deletedIds)).toEqual([]);
    expect(extractQuotedReferences({}, deletedIds)).toEqual([]);
    expect(extractQuotedReferences({ referencedMessages: 'bad' }, deletedIds)).toEqual([]);
  });

  it('skips non-object, non-string-id, and non-deleted entries while extracting matching snapshots', () => {
    const metadata = {
      referencedMessages: [
        null,
        undefined,
        'corrupt',
        { discordMessageId: 123, content: 'wrong id type' },
        { discordMessageId: 'd-surviving', content: 'still alive' },
        { discordMessageId: 'd-1', content: '  stored quote text  ' },
        { discordMessageId: 'd-2', content: 42 },
      ],
    };

    expect(extractQuotedReferences(metadata, deletedIds)).toEqual([
      { discordMessageId: 'd-1', storedTexts: ['stored quote text'] },
      { discordMessageId: 'd-2', storedTexts: [] },
    ]);
  });

  it('appends referenceSearchText-shaped content + attachmentEnrichment descriptions', () => {
    const metadata = {
      referencedMessages: [
        {
          discordMessageId: 'd-1',
          content: '  ok  ',
          attachmentEnrichment: [
            null,
            undefined,
            { description: 99 },
            { description: '   ' },
            { url: 'https://cdn.example/a.png', kind: 'image', description: '  A sunset ridge  ' },
            { url: 'https://cdn.example/b.ogg', kind: 'voice', description: 'Voice memo text' },
          ],
        },
        {
          discordMessageId: 'd-2',
          content: '   ',
          attachmentEnrichment: [
            { url: 'https://cdn.example/c.png', kind: 'image', description: 'Media-only caption' },
          ],
        },
      ],
    };

    expect(extractQuotedReferences(metadata, deletedIds)).toEqual([
      {
        discordMessageId: 'd-1',
        storedTexts: ['ok', 'ok\nA sunset ridge\nVoice memo text'],
      },
      {
        discordMessageId: 'd-2',
        storedTexts: ['Media-only caption'],
      },
    ]);
  });

  it('ignores non-array or empty attachmentEnrichment without duplicating content', () => {
    const metadata = {
      referencedMessages: [
        { discordMessageId: 'd-1', content: 'plain text', attachmentEnrichment: 'invalid' },
        {
          discordMessageId: 'd-2',
          content: 'no desc',
          attachmentEnrichment: [{ description: '' }],
        },
      ],
    };

    expect(extractQuotedReferences(metadata, deletedIds)).toEqual([
      { discordMessageId: 'd-1', storedTexts: ['plain text'] },
      { discordMessageId: 'd-2', storedTexts: ['no desc'] },
    ]);
  });
});

describe('extractQuotedReferencesByAuthor', () => {
  const authorId = '900000000000000071';

  it('returns empty array when authorDiscordId is empty', () => {
    const metadata = {
      referencedMessages: [{ discordMessageId: 'd-1', authorDiscordId: '', content: 'nope' }],
    };

    expect(extractQuotedReferencesByAuthor(metadata, '')).toEqual([]);
  });

  it('returns empty array for null, undefined, primitive, missing, or non-array metadata', () => {
    expect(extractQuotedReferencesByAuthor(null, authorId)).toEqual([]);
    expect(extractQuotedReferencesByAuthor(undefined, authorId)).toEqual([]);
    expect(extractQuotedReferencesByAuthor('not-an-object', authorId)).toEqual([]);
    expect(extractQuotedReferencesByAuthor({}, authorId)).toEqual([]);
    expect(extractQuotedReferencesByAuthor({ referencedMessages: 'bad' }, authorId)).toEqual([]);
  });

  it('extracts matching author entries with content and attachmentEnrichment while skipping non-matching or missing authorDiscordId', () => {
    const metadata = {
      referencedMessages: [
        null,
        'corrupt',
        { discordMessageId: 'd-no-author', content: 'no author field' },
        { discordMessageId: 'd-other', authorDiscordId: '900000000000000099', content: 'other' },
        {
          discordMessageId: 'd-1',
          authorDiscordId: authorId,
          content: '  Alice quote  ',
          attachmentEnrichment: [
            { url: 'https://cdn.example/a.png', kind: 'image', description: '  A misty valley  ' },
          ],
        },
        {
          authorDiscordId: authorId,
          content: 'missing message id',
        },
        {
          discordMessageId: 42,
          authorDiscordId: authorId,
          content: 'non-string message id',
        },
      ],
    };

    expect(extractQuotedReferencesByAuthor(metadata, authorId)).toEqual([
      {
        discordMessageId: 'd-1',
        storedTexts: ['Alice quote', 'Alice quote\nA misty valley'],
      },
      {
        discordMessageId: '',
        storedTexts: ['missing message id'],
      },
      {
        discordMessageId: '',
        storedTexts: ['non-string message id'],
      },
    ]);
  });
});

describe('buildNeedles', () => {
  it('deduplicates by normalized form, skips blanks, counts paragraphs after trim, and enforces the 40-char boundary', () => {
    const len39 = 'a'.repeat(39);
    const len40 = 'b'.repeat(40);
    const needles = buildNeedles([
      '   \n\t ',
      '  hello   world  ',
      'hello\nworld',
      '\n\nsingle trimmed\n\n',
      'first para\n\nsecond para',
      len39,
      len40,
    ]);

    expect(needles).toEqual([
      { normalized: 'hello world', segmentCount: 1, matchByContainment: false },
      { normalized: 'single trimmed', segmentCount: 1, matchByContainment: false },
      { normalized: 'first para second para', segmentCount: 2, matchByContainment: false },
      { normalized: len39, segmentCount: 1, matchByContainment: false },
      { normalized: len40, segmentCount: 1, matchByContainment: true },
    ]);
  });
});

describe('cutQuotedTextFromExchange', () => {
  it('preserves word boundaries when normalizing whitespace (does not collapse spaces to empty)', () => {
    const needles = buildNeedles(['secret plan']);
    const text = '{user}: hi\n\n[Referenced content: secretplan]\n{assistant}: ok';
    expect(cutQuotedTextFromExchange(text, needles)).toBe(text);
  });

  it('matches at exact 40-char containment boundary and rejects 39-char containment', () => {
    const len39 = 'a'.repeat(39);
    const len40 = 'b'.repeat(40);
    const text39 = `{user}: hi\n\n[Referenced content: ${len39} extra]\n{assistant}: ok`;
    const text40 = `{user}: hi\n\n[Referenced content: ${len40} extra]\n{assistant}: ok`;

    expect(cutQuotedTextFromExchange(text39, buildNeedles([len39]))).toBe(text39);
    expect(cutQuotedTextFromExchange(text40, buildNeedles([len40]))).toBe(
      '{user}: hi\n{assistant}: ok'
    );
  });

  it('drops a multi-paragraph deleted quote without disturbing surviving segments before or after it', () => {
    const multiPara = 'first deleted paragraph\n\nsecond deleted paragraph';
    const text = `{user}: reply\n\n[Referenced content: keep before\n\n${multiPara}\n\nkeep after]\n{assistant}: ok`;

    expect(cutQuotedTextFromExchange(text, buildNeedles([multiPara]))).toBe(
      '{user}: reply\n\n[Referenced content: keep before\n\nkeep after]\n{assistant}: ok'
    );
  });

  it('cuts only the real trailing block when user text contains a literal referenced-block marker (F3)', () => {
    const text =
      '{user}: Look at this literal:\n\n[Referenced content: literal example]\nAnd my real reply\n\n[Referenced content: deleted secret]\n{assistant}: Sure!';

    expect(cutQuotedTextFromExchange(text, buildNeedles(['deleted secret']))).toBe(
      '{user}: Look at this literal:\n\n[Referenced content: literal example]\nAnd my real reply\n{assistant}: Sure!'
    );
  });

  it('skips off-template shapes independently: missing user prefix, missing assistant separator, duplicate assistant separator, unclosed block, no block', () => {
    const longNeedle = 'c'.repeat(40);
    const needles = buildNeedles(['secret', longNeedle]);

    const missingUserPrefix = 'raw text\n\n[Referenced content: secret]\n{assistant}: ok';
    expect(cutQuotedTextFromExchange(missingUserPrefix, needles)).toBe(missingUserPrefix);

    const missingAssistantSep = '{user}: hi\n\n[Referenced content: secret]';
    expect(cutQuotedTextFromExchange(missingAssistantSep, needles)).toBe(missingAssistantSep);

    const duplicateAssistantSep =
      '{user}: hi\n\n[Referenced content: secret]\n{assistant}: one\n{assistant}: two';
    expect(cutQuotedTextFromExchange(duplicateAssistantSep, needles)).toBe(duplicateAssistantSep);

    const trailingTextAfterBracket = `{user}: hi\n\n[Referenced content: ${longNeedle}] trailing\n{assistant}: ok`;
    expect(cutQuotedTextFromExchange(trailingTextAfterBracket, needles)).toBe(
      trailingTextAfterBracket
    );

    const noBlock = '{user}: hi\n{assistant}: plain reply';
    expect(cutQuotedTextFromExchange(noBlock, needles)).toBe(noBlock);
  });

  describe('forwarded user turns', () => {
    it('leaves a forward containing an inner referenced marker unchanged when there is no outer block', () => {
      // `splitMemoryContent` fails closed on this shape on purpose, while the
      // cut leaves it alone because there is no outer reply block to cut; the
      // two are not meant to match.
      const text =
        '{user}: [Forwarded content: look\n\n[Referenced content: deleted secret]]\n{assistant}: ok';
      expect(cutQuotedTextFromExchange(text, buildNeedles(['deleted secret']))).toBe(text);
    });

    it('cuts only the real outer referenced block when a forward also contains an inner marker', () => {
      const text =
        '{user}: [Forwarded content: look\n\n[Referenced content: x]]\n\n[Referenced content: deleted quote]\n{assistant}: ok';
      expect(cutQuotedTextFromExchange(text, buildNeedles(['deleted quote']))).toBe(
        '{user}: [Forwarded content: look\n\n[Referenced content: x]]\n{assistant}: ok'
      );
    });

    it('cuts only the outer block on a forward ending with ] or containing [Forwarded content: x]', () => {
      const endingBracket =
        '{user}: [Forwarded content: see [note]]\n\n[Referenced content: deleted quote]\n{assistant}: ok';
      expect(cutQuotedTextFromExchange(endingBracket, buildNeedles(['deleted quote']))).toBe(
        '{user}: [Forwarded content: see [note]]\n{assistant}: ok'
      );

      const nestedMarker =
        '{user}: [Forwarded content: [Forwarded content: x]]\n\n[Referenced content: deleted quote]\n{assistant}: ok';
      expect(cutQuotedTextFromExchange(nestedMarker, buildNeedles(['deleted quote']))).toBe(
        '{user}: [Forwarded content: [Forwarded content: x]]\n{assistant}: ok'
      );
    });

    it('fails closed on a forward holding "]\\n\\n[Referenced content: x]" before a real outer deleted block', () => {
      const text =
        '{user}: [Forwarded content: a [b]\n\n[Referenced content: x]]\n\n[Referenced content: deleted quote]\n{assistant}: ok';
      expect(cutQuotedTextFromExchange(text, buildNeedles(['deleted quote']))).toBe(
        '{user}: [Forwarded content: a [b]\n{assistant}: ok'
      );
    });

    it('cuts a real referenced block off an unclosed user-typed forwarded marker', () => {
      const text =
        '{user}: [Forwarded content: foo\n\n[Referenced content: PRIVATE QUOTE]\n{assistant}: ok';
      expect(cutQuotedTextFromExchange(text, buildNeedles(['PRIVATE QUOTE']))).toBe(
        '{user}: [Forwarded content: foo\n{assistant}: ok'
      );
    });

    it('cuts an earlier deleted segment inside an outer block that also contains a nested referenced marker', () => {
      const text =
        '{user}: [Forwarded content: normal]\n\n[Referenced content: deleted quote\n\n[Referenced content: live quote]]\n{assistant}: ok';
      // Expected under current rejoin rules: the surviving segment still carries the inner literal marker and is re-wrapped inside the outer `[Referenced content: ...]`.
      expect(cutQuotedTextFromExchange(text, buildNeedles(['deleted quote']))).toBe(
        '{user}: [Forwarded content: normal]\n\n[Referenced content: [Referenced content: live quote]]\n{assistant}: ok'
      );
    });

    it('keeps surviving outer segments while over-cutting an ambiguous nested marker before the outer block', () => {
      const text =
        '{user}: [Forwarded content: a [b]\n\n[Referenced content: x]]\n\n[Referenced content: deleted quote\n\nsurviving quote]\n{assistant}: ok';
      expect(cutQuotedTextFromExchange(text, buildNeedles(['deleted quote']))).toBe(
        '{user}: [Forwarded content: a [b]\n\n[Referenced content: surviving quote]\n{assistant}: ok'
      );
    });

    it('leaves a forward containing an inner referenced marker unchanged when no needle matches', () => {
      const text = '{user}: [Forwarded content: look\n\n[Referenced content: x]]\n{assistant}: ok';
      expect(cutQuotedTextFromExchange(text, buildNeedles(['unrelated quote']))).toBe(text);
    });
  });

  describe('ambiguous and legacy assistant-tail blocks', () => {
    it('leaves the exchange unchanged when both user and assistant halves carry trailing referenced blocks', () => {
      const text =
        '{user}: hi\n\n[Referenced content: user quote]\n{assistant}: hello\n\n[Referenced content: assistant quote]';
      expect(cutQuotedTextFromExchange(text, buildNeedles(['user quote', 'assistant quote']))).toBe(
        text
      );
    });

    it('cuts a matching deleted segment from a legacy assistant-tail referenced block when the user half has none', () => {
      const text = '{user}: hi\n{assistant}: hello\n\n[Referenced content: deleted quote]';
      expect(cutQuotedTextFromExchange(text, buildNeedles(['deleted quote']))).toBe(
        '{user}: hi\n{assistant}: hello'
      );
    });
  });
});
