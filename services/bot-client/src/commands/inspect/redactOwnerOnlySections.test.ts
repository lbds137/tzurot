import { describe, it, expect } from 'vitest';
import type { DiagnosticPayload } from '@tzurot/common-types/types/diagnostic';
import {
  redactPayloadOwnerOnlySections,
  REDACTED_OWNER_ONLY_SECTION,
} from './redactOwnerOnlySections.js';
import { payloadForViewer } from './maskHeaderIdTags.js';

type Messages = DiagnosticPayload['assembledPrompt']['messages'];

function redact(messages: Messages): Messages {
  const payload = {
    assembledPrompt: { messages, totalTokenEstimate: 1 },
  } as unknown as DiagnosticPayload;
  return redactPayloadOwnerOnlySections(payload).assembledPrompt.messages;
}

function redactText(content: string): string {
  return redact([{ role: 'user', content }])[0].content;
}

describe('redactPayloadOwnerOnlySections', () => {
  it('replaces the body and keeps the tags and surrounding text', () => {
    expect(redactText('before\n<voice_anchor>\ncard\n</voice_anchor>\nafter')).toBe(
      `before\n<voice_anchor>${REDACTED_OWNER_ONLY_SECTION}</voice_anchor>\nafter`
    );
  });

  it('redacts a memory archive block that carries attributes', () => {
    expect(redactText('<memory_archive usage="x">\nnote\n</memory_archive>')).toBe(
      `<memory_archive usage="x">${REDACTED_OWNER_ONLY_SECTION}</memory_archive>`
    );
  });

  it('hides everything after the opening tag of an unclosed block', () => {
    expect(redactText('before <voice_anchor>card and the rest')).toBe(
      `before <voice_anchor>${REDACTED_OWNER_ONLY_SECTION}`
    );
  });

  it('hides from an opening tag that never ends', () => {
    expect(redactText('before <voice_anchor card')).toBe(`before ${REDACTED_OWNER_ONLY_SECTION}`);
  });

  it('redacts every block in one message', () => {
    expect(
      redactText('<voice_anchor>one</voice_anchor> mid <voice_anchor>two</voice_anchor>')
    ).toBe(
      `<voice_anchor>${REDACTED_OWNER_ONLY_SECTION}</voice_anchor> mid ` +
        `<voice_anchor>${REDACTED_OWNER_ONLY_SECTION}</voice_anchor>`
    );
  });

  it('matches tags case-insensitively', () => {
    expect(redactText('<Voice_Anchor>card</VOICE_ANCHOR >')).toBe(
      `<Voice_Anchor>${REDACTED_OWNER_ONLY_SECTION}</VOICE_ANCHOR >`
    );
  });

  it('redacts messages of every role', () => {
    const content = '<voice_anchor>card</voice_anchor>';
    const result = redact([
      { role: 'system', content },
      { role: 'user', content },
      { role: 'assistant', content },
    ]);
    for (const message of result) {
      expect(message.content).not.toContain('card</');
    }
  });

  it('leaves text without owner-only sections unchanged', () => {
    const content = '<facts>\nfact\n</facts> and <voice_anchored>x</voice_anchored>';
    expect(redactText(content)).toBe(content);
  });

  it('does not mutate the input payload', () => {
    const messages: Messages = [{ role: 'user', content: '<voice_anchor>card</voice_anchor>' }];
    redact(messages);
    expect(messages[0].content).toBe('<voice_anchor>card</voice_anchor>');
  });

  it('returns a payload without an assembled prompt as is', () => {
    const payload = {} as unknown as DiagnosticPayload;
    expect(redactPayloadOwnerOnlySections(payload)).toBe(payload);
  });
});

describe('top-level blocks of the volatile prefix', () => {
  const hidden = REDACTED_OWNER_ONLY_SECTION;
  const context = '<context>\n<datetime>now</datetime>\n</context>';
  const facts = '<facts usage="x">\n<fact>FACT</fact>\n</facts>';
  const references = '<contextual_references>\nREFERENCE\n</contextual_references>';
  const turn = '<from id="p1">User</from>\n\nUSER-TURN';

  it('hides an unlisted section and keeps later viewer sections and the turn', () => {
    const content = [context, '<future_section>SECRET</future_section>', references, turn].join(
      '\n\n'
    );
    expect(redactText(content)).toBe(
      [context, `<future_section>${hidden}</future_section>`, references, turn].join('\n\n')
    );
  });

  it('hides an unclosed unlisted section to the end', () => {
    expect(redactText(`${context}\n\n<future_section>SECRET\n\n${turn}`)).toBe(
      `${context}\n\n<future_section>${hidden}`
    );
  });

  it('hides from an unlisted opening tag that never ends', () => {
    expect(redactText(`${context}\n\n<future_section SECRET`)).toBe(`${context}\n\n${hidden}`);
  });

  it('treats a tag named like an object property as unlisted', () => {
    expect(redactText(`${context}\n\n<constructor>SECRET</constructor>`)).toBe(
      `${context}\n\n<constructor>${hidden}</constructor>`
    );
  });

  it('leaves unlisted tags alone in a message with no volatile prefix', () => {
    const content = '<future_section>words</future_section>';
    expect(redactText(content)).toBe(content);
  });

  it('leaves the system message to the whole-message redaction', () => {
    const content = `${context}\n\n<future_section>words</future_section>`;
    expect(redact([{ role: 'system', content }])[0].content).toBe(content);
  });

  // The turn strings are the ones ai-worker's PromptBuilder tests pin for the
  // real builder.
  it.each([
    ['text', turn],
    ['attachments', '<from id="p1">User</from>\n\nUSER-TURN\n\n[Image: cat.png]\na cat'],
    ['embeds', '<from id="p1">User</from>\n\nUSER-TURN\n<embeds>\n<embed>E</embed>\n</embeds>'],
    ['embeds with no speaker or text', '<embeds>\n<embed>E</embed>\n</embeds>'],
    ['text with no speaker', 'USER-TURN'],
  ])("keeps the speaker's own turn intact: %s", (_, speakerTurn) => {
    const content = [context, facts, references, speakerTurn].join('\n\n');
    expect(redactText(content)).toBe(content);
  });

  // The shape ai-worker renders for a body that quotes its own closing tag.
  it.each(['voice_anchor', 'memory_archive'])(
    'hides an escaped closing tag and what follows it inside %s',
    tag => {
      const body = `&lt;/${tag}&gt; AFTER-ESCAPE-SENTINEL`;
      const payload = {
        assembledPrompt: {
          messages: [
            { role: 'user', content: `${context}\n\n<${tag}>\n${body}\n</${tag}>\n\n${turn}` },
          ],
          totalTokenEstimate: 1,
        },
      } as unknown as DiagnosticPayload;

      const result = payloadForViewer(payload, { canViewCharacter: false, isBotOwner: false });
      const [message] = result.assembledPrompt.messages;

      expect(message.content).not.toContain('AFTER-ESCAPE-SENTINEL');
      expect(message.content).toContain('USER-TURN');
    }
  );
});
