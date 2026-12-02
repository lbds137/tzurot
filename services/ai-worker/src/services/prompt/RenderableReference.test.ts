/**
 * Tests for the canonical reference shape, its renderer, and the dedup projection.
 */

import { describe, it, expect, vi } from 'vitest';
import { APP_SETTINGS } from '@tzurot/common-types/constants/service';
import { TEXT_LIMITS } from '@tzurot/common-types/constants/discord';
import { enrichmentKey } from './QuoteFormatter.js';
import {
  absolutePromptTime,
  dedupeReference,
  promptTime,
  referenceFromId,
  referenceSearchText,
  renderReference,
  type RenderableReference,
} from './RenderableReference.js';

function reference(over: Partial<RenderableReference> = {}): RenderableReference {
  return {
    number: 3,
    from: 'Vladlena',
    fromId: 'persona-uuid',
    username: 'vlad',
    role: 'user',
    time: '2026-07-20 (Mon) • 1 week ago',
    content: 'the original message text',
    locationContext: '<location type="guild">\n<server name="Guild"/>\n</location>',
    embedsXml: ['<embed>\n<title>An embed</title>\n</embed>'],
    attachments: [
      { kind: 'image', filename: 'photo.png', contentType: 'image/png', description: 'a cat' },
    ],
    ...over,
  };
}

describe('renderReference', () => {
  it('renders every drawn field onto the quote', () => {
    const xml = renderReference(reference());

    expect(xml).toContain(
      '<quote number="3" from="Vladlena" from_id="persona-uuid" username="vlad" role="user" t="2026-07-20 (Mon) • 1 week ago">'
    );
    expect(xml).toContain('<content>the original message text</content>');
    expect(xml).toContain('<server name="Guild"/>');
    expect(xml).toContain('<title>An embed</title>');
    expect(xml).toContain('<image filename="photo.png" type="image/png">a cat</image>');
  });

  it('renders forwarding from the FIELD, not from a caller-supplied mode', () => {
    expect(renderReference(reference({ isForwarded: true }))).toContain('type="forward"');
    expect(renderReference(reference({ isForwarded: false }))).not.toContain('type="forward"');
    expect(renderReference(reference())).not.toContain('type="forward"');
  });

  it('keeps a forwarded reference every OTHER attribute too', () => {
    // The forwarded path used to run through a wrapper that hardcoded the
    // author and dropped number/role/username/location on every forwarded reply.
    const xml = renderReference(reference({ isForwarded: true }));

    expect(xml).toContain('number="3"');
    expect(xml).toContain('from="Vladlena"');
    expect(xml).toContain('username="vlad"');
    expect(xml).toContain('role="user"');
    expect(xml).toContain('<server name="Guild"/>');
  });

  describe('username', () => {
    it('is emitted when it differs from the rendered name', () => {
      expect(renderReference(reference({ from: 'Vladlena', username: 'vlad' }))).toContain(
        'username="vlad"'
      );
    });

    it('is omitted when it duplicates the rendered name', () => {
      expect(renderReference(reference({ from: 'vlad', username: 'vlad' }))).not.toContain(
        'username='
      );
    });

    it('is omitted when empty or absent', () => {
      expect(renderReference(reference({ username: '' }))).not.toContain('username=');
      expect(renderReference(reference({ username: undefined }))).not.toContain('username=');
    });
  });

  it('omits empty sections rather than emitting hollow ones', () => {
    const xml = renderReference(
      reference({ content: '', locationContext: undefined, embedsXml: undefined, attachments: [] })
    );

    expect(xml).not.toContain('<content>');
    expect(xml).not.toContain('<embeds>');
    expect(xml).not.toContain('<attachments>');
  });
});

describe('promptTime', () => {
  it('formats a usable timestamp', () => {
    expect(promptTime('2026-07-20T14:32:00Z')).toContain('2026-07-20');
  });

  it('returns undefined rather than an empty t="" attribute', () => {
    expect(promptTime(undefined)).toBeUndefined();
    expect(promptTime('')).toBeUndefined();
    expect(promptTime('not a date')).toBeUndefined();
  });

  it('honours a threaded timezone, and falls back to the default zone when omitted', () => {
    // Recent (minutes-old) so formatPromptTimestamp's <7-day branch includes
    // a clock; expected values are derived from the SAME instant via
    // Intl.DateTimeFormat rather than hand-written, so the test holds at
    // whatever real time it runs.
    const ts = new Date(Date.now() - 5 * 60_000).toISOString();
    const clockIn = (timezone: string): string =>
      new Date(ts).toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: timezone,
      });

    const laResult = promptTime(ts, 'America/Los_Angeles');
    const defaultResult = promptTime(ts);

    expect(laResult).toContain(clockIn('America/Los_Angeles'));
    // The APP_SETTINGS.TIMEZONE fallback — an omitted second argument must
    // still resolve to this zone, never 'UTC'.
    expect(defaultResult).toContain(clockIn('America/New_York'));
    expect(laResult).not.toBe(defaultResult);
  });

  it('mutates across the clock — live volatile-tier content keeps the relative form', () => {
    // The OPPOSITE of absolutePromptTime's property, pinned on purpose: the
    // relative delta formatPromptTimestamp appends re-renders differently as
    // the wall clock advances, which is correct for live
    // <contextual_references> (rebuilt fresh each turn — the delta is useful
    // there) and is exactly why history-tier quotes must NOT use this helper.
    // ReferencedMessageFormatter.ts passes live references through promptTime
    // by deliberate choice.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
      const ts = '2026-12-02T11:55:00.000Z';
      const first = promptTime(ts);
      vi.setSystemTime(new Date('2026-12-02T12:05:00Z'));
      const second = promptTime(ts);

      expect(first).toBeDefined();
      expect(second).not.toBe(first);
      expect(first).toMatch(/\d+ minutes? ago$/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('absolutePromptTime', () => {
  it('renders the absolute shape "YYYY-MM-DD (Day) HH:MM" with no relative clause', () => {
    const rendered = absolutePromptTime('2026-12-01T12:00:00.000Z');

    expect(rendered).toMatch(/^\d{4}-\d{2}-\d{2} \([A-Za-z]{3}\) \d{2}:\d{2}$/);
    expect(rendered).not.toMatch(/ago/);
  });

  it('returns undefined for absent, empty, and unparseable timestamps', () => {
    expect(absolutePromptTime(undefined)).toBeUndefined();
    expect(absolutePromptTime('')).toBeUndefined();
    expect(absolutePromptTime('not a date')).toBeUndefined();
  });

  it('renders an omitted timezone identically to the explicit default zone', () => {
    // The fallback claim, probed rather than re-read: formatAbsoluteTimestamp
    // resolves an absent zone to APP_SETTINGS.TIMEZONE internally, so the two
    // calls must produce byte-identical output — never a 'UTC' guess.
    const ts = '2026-01-15T02:00:00.000Z';

    expect(absolutePromptTime(ts)).toBe(absolutePromptTime(ts, APP_SETTINGS.TIMEZONE));
    expect(absolutePromptTime(ts)).toMatch(/^\d{4}-\d{2}-\d{2} \([A-Za-z]{3}\) \d{2}:\d{2}$/);
  });

  it('is byte-stable across an advancing wall clock', () => {
    // The property that makes this helper the history-tier entry point: frozen
    // prompt-prefix bytes must serialize identically no matter how much time
    // passes between renders (the provider prompt-cache premise). promptTime's
    // test above pins the opposite direction for the volatile tier.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
      const ts = '2026-12-01T12:00:00.000Z';
      const first = absolutePromptTime(ts);
      vi.setSystemTime(new Date('2026-12-02T12:05:00Z'));
      const second = absolutePromptTime(ts);

      expect(first).toBeDefined();
      expect(second).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('dedupeReference', () => {
  it('inherits EVERY field except the three it always subtracts', () => {
    // The structural guard on the whole projection. A field-by-field rebuild —
    // the shape this replaced, and the source of three separate dropped-field
    // bugs — fails here the moment someone adds a field to the reference and
    // forgets to copy it, because this walks the object's own keys rather than
    // a list someone has to remember to update.
    const full = reference({ isForwarded: true });
    const stub = dedupeReference(full, false);
    const subtracted = new Set(['content', 'locationContext', 'embedsXml']);

    for (const key of Object.keys(full) as (keyof RenderableReference)[]) {
      if (subtracted.has(key)) {
        continue;
      }
      expect(stub[key], `field "${key}" was not inherited by the projection`).toEqual(full[key]);
    }

    expect(stub.locationContext).toBeUndefined();
    expect(stub.embedsXml).toBeUndefined();
    expect(stub.content).not.toBe(full.content);
  });

  it('drops location and embeds from the rendered stub', () => {
    const xml = renderReference(dedupeReference(reference(), false));

    expect(xml).not.toContain('<server name="Guild"/>');
    expect(xml).not.toContain('<embeds>');
  });

  it('keeps attachments — their enrichment exists nowhere else', () => {
    const xml = renderReference(dedupeReference(reference(), false));

    expect(xml).toContain('<image filename="photo.png" type="image/png">a cat</image>');
  });

  it('names an UNDESCRIBED attachment instead of omitting it', () => {
    const xml = renderReference(
      dedupeReference(
        reference({
          attachments: [{ kind: 'image', filename: 'broken.png', contentType: 'image/png' }],
        }),
        false
      )
    );

    expect(xml).toContain('<image filename="broken.png" type="image/png"/>');
  });

  it('prepends the plain marker when no attachment carries enrichment', () => {
    const stub = dedupeReference(
      reference({ attachments: [{ kind: 'file', filename: 'report.pdf' }] }),
      false
    );

    expect(stub.content).toContain('[Referenced message — full text in the chat log]');
    expect(stub.content).not.toContain('its media is described here');
  });

  it('earns the media clause only from actual enrichment', () => {
    const described = dedupeReference(reference(), false);
    const undescribed = dedupeReference(
      reference({ attachments: [{ kind: 'image', filename: 'x.png', status: 'undescribed' }] }),
      false
    );

    expect(described.content).toContain('its media is described here');
    expect(undescribed.content).not.toContain('its media is described here');
  });

  describe('subtracting enrichment the chat log already renders', () => {
    it('drops an attachment whose description the chat log carries', () => {
      const stub = dedupeReference(reference(), false, new Set([enrichmentKey('image', 'a cat')]));

      expect(stub.attachments).toEqual([]);
      // And the prefix follows the subtraction rather than the input: promising
      // "its media is described here" beside nothing is the same class of false
      // claim this whole change exists to remove.
      expect(stub.content).not.toContain('its media is described here');
    });

    it('keeps an attachment the chat log does NOT carry', () => {
      const stub = dedupeReference(
        reference(),
        false,
        new Set([enrichmentKey('image', 'some other description')])
      );

      expect(renderReference(stub)).toContain('a cat');
      expect(stub.content).toContain('its media is described here');
    });

    it('subtracts per attachment, not all-or-nothing', () => {
      const stub = dedupeReference(
        reference({
          attachments: [
            { kind: 'image', filename: 'carried.png', description: 'in the chat log' },
            { kind: 'image', filename: 'orphan.png', description: 'nowhere else' },
          ],
        }),
        false,
        new Set([enrichmentKey('image', 'in the chat log')])
      );

      expect(stub.attachments).toHaveLength(1);
      expect(renderReference(stub)).toContain('nowhere else');
      expect(renderReference(stub)).not.toContain('carried.png');
    });

    it('never subtracts an UNDESCRIBED attachment', () => {
      // The chat log has nothing to render for it either, so the stub is its
      // only mention — subtracting would erase the fact that it exists.
      const stub = dedupeReference(
        reference({
          attachments: [{ kind: 'image', filename: 'broken.png', status: 'undescribed' }],
        }),
        false,
        new Set([enrichmentKey('image', 'a cat')])
      );

      expect(renderReference(stub)).toContain(
        '<image filename="broken.png" status="undescribed"/>'
      );
    });

    it('does not subtract across modalities on identical text', () => {
      // The set is keyed by kind, so a TRANSCRIPT the chat log carries cannot
      // cancel an image described with the same words. Improbable, but the two
      // strings come from different producers and mean different things, and
      // conflating them drops an element for a reason unrelated to it.
      const stub = dedupeReference(
        reference({
          attachments: [{ kind: 'image', filename: 'sign.png', description: 'meet me at seven' }],
        }),
        false,
        new Set([enrichmentKey('voice', 'meet me at seven')])
      );

      expect(renderReference(stub)).toContain('meet me at seven');
    });

    it('subtracts nothing when the caller supplies no set', () => {
      // The safe default, and it has a direction: a duplicated description costs
      // tokens, a dropped one costs the answer.
      expect(dedupeReference(reference(), false).attachments).toEqual(reference().attachments);
      expect(dedupeReference(reference(), false, new Set()).attachments).toEqual(
        reference().attachments
      );
    });
  });

  describe('the preview', () => {
    it('is kept for OUR OWN persona — a contentless stub names nothing the model can resolve', () => {
      // The continuation risk this preview once guarded against is blocked in
      // the prompt itself (OUTPUT_CONSTRAINTS plus the <contextual_references>
      // instruction), so the assistant role gets the same preview every other
      // role gets rather than a marker with no referent.
      const stub = dedupeReference(
        reference({ role: 'assistant', content: 'my earlier line', attachments: [] }),
        false
      );

      expect(stub.content).toContain('my earlier line');
      expect(stub.content).toBe(
        '[Referenced message — full text in the chat log]\n\nmy earlier line'
      );
    });

    it('caps an assistant preview at the same limit as every other role', () => {
      const long = 'y'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT + 50);
      const stub = dedupeReference(
        reference({ role: 'assistant', content: long, attachments: [] }),
        false
      );

      expect(stub.content).toContain('y'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT) + '...');
      expect(stub.content).not.toContain('y'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT + 1));
    });

    it('is KEPT for a third-party bot — not our text, so the trap does not apply', () => {
      const stub = dedupeReference(
        reference({ role: 'bot', content: 'a webhook posted this' }),
        false
      );

      expect(stub.content).toContain('a webhook posted this');
    });

    it('is kept for a person', () => {
      expect(dedupeReference(reference({ role: 'user' }), false).content).toContain(
        'the original message text'
      );
    });

    it('is kept for a sibling persona', () => {
      const stub = dedupeReference(
        reference({ role: 'character', content: 'sibling said this' }),
        false
      );

      expect(stub.content).toContain('sibling said this');
    });

    it('is capped, and the cap applies to the text alone', () => {
      const long = 'x'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT + 50);
      const stub = dedupeReference(reference({ content: long }), false);

      expect(stub.content).toContain('x'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT) + '...');
      expect(stub.content).not.toContain('x'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT + 1));
    });

    it('leaves a marker-only stub with no trailing blank line', () => {
      const stub = dedupeReference(reference({ content: '' }), false);

      expect(stub.content.endsWith('\n')).toBe(false);
    });
  });

  describe('the media fallback preview', () => {
    const DESCRIPTION = 'a cat asleep on a sunlit windowsill';

    function imageOnly(description: string = DESCRIPTION): RenderableReference {
      return reference({
        content: '',
        attachments: [
          { kind: 'image', filename: 'cat.png', contentType: 'image/png', description },
        ],
      });
    }

    it('anchors an image-only stub whose description the chat log carries', () => {
      // Nothing text-derived exists and the subtraction takes the only
      // enrichment, so without this the stub is a bare marker naming nothing.
      const stub = dedupeReference(
        imageOnly(),
        false,
        new Set([enrichmentKey('image', DESCRIPTION)])
      );

      expect(stub.attachments).toEqual([]);
      expect(stub.content).toContain(DESCRIPTION);
      expect(stub.content).toContain('described in full in the chat log');
      // It must NOT claim a full TEXT copy is waiting there — there is no text.
      expect(stub.content).not.toContain('full text in the chat log');
    });

    it('leaves the surviving-enrichment stub alone — the attachment already describes it', () => {
      const stub = dedupeReference(
        imageOnly(),
        false,
        new Set([enrichmentKey('image', 'a completely different photo')])
      );

      expect(stub.content).toBe(
        '[Referenced message — full text in the chat log; its media is described here]'
      );
      expect(renderReference(stub)).toContain(DESCRIPTION);
    });

    it('treats whitespace-only content as empty for the fallback trigger', () => {
      // capDedupText does not trim, so a single-space message would otherwise
      // count as "has text" and silently drop the description the fallback
      // exists to preserve.
      const stub = dedupeReference(
        reference({
          content: '  ',
          attachments: [
            {
              kind: 'image',
              filename: 'cat.png',
              contentType: 'image/png',
              description: DESCRIPTION,
            },
          ],
        }),
        false,
        new Set([enrichmentKey('image', DESCRIPTION)])
      );

      expect(stub.content).toContain(DESCRIPTION);
      expect(stub.content).toContain('described in full in the chat log');
    });

    it('triggers the fallback even when the whitespace run outlives the cap', () => {
      // The emptiness test must run on the RAW content: capping first appends
      // '...' to a >cap whitespace run, and that suffix survives a trim.
      const stub = dedupeReference(
        reference({
          content: ' '.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT + 50),
          attachments: [
            {
              kind: 'image',
              filename: 'cat.png',
              contentType: 'image/png',
              description: DESCRIPTION,
            },
          ],
        }),
        false,
        new Set([enrichmentKey('image', DESCRIPTION)])
      );

      expect(stub.content).toContain(DESCRIPTION);
      expect(stub.content).toContain('described in full in the chat log');
    });

    it('caps the media fallback at the same limit as the text preview', () => {
      const long = 'z'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT + 50);
      const stub = dedupeReference(imageOnly(long), false, new Set([enrichmentKey('image', long)]));

      expect(stub.content).toContain('z'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT) + '...');
      expect(stub.content).not.toContain('z'.repeat(TEXT_LIMITS.DEDUP_STUB_CONTENT + 1));
    });

    it('leaves a bare marker when there is no enrichment anywhere to fall back to', () => {
      const stub = dedupeReference(
        reference({ content: '', attachments: [{ kind: 'file', filename: 'report.pdf' }] }),
        false
      );

      expect(stub.content).toBe('[Referenced message — full text in the chat log]');
    });
  });

  describe('realMessagesEnabled wording (PR 2.3, D5b)', () => {
    it('drops the false "chat log" claim from the plain marker', () => {
      const stub = dedupeReference(
        reference({ attachments: [{ kind: 'file', filename: 'report.pdf' }] }),
        true
      );

      expect(stub.content).toContain(
        '[Referenced message — full text appears earlier in the conversation]'
      );
      expect(stub.content).not.toContain('chat log');
    });

    it('drops the false "chat log" claim from the with-media marker', () => {
      const stub = dedupeReference(reference({ content: '' }), true);

      expect(stub.content).toBe(
        '[Referenced message — full text appears earlier in the conversation; its media is described here]'
      );
      expect(stub.content).not.toContain('chat log');
    });

    it('drops the false "chat log" claim from the media-only-fallback marker', () => {
      const description = 'a cat asleep on a sunlit windowsill';
      const stub = dedupeReference(
        reference({
          content: '',
          attachments: [
            { kind: 'image', filename: 'cat.png', contentType: 'image/png', description },
          ],
        }),
        true,
        new Set([enrichmentKey('image', description)])
      );

      expect(stub.content).toContain(description);
      expect(stub.content).toContain('described in full earlier in the conversation');
      expect(stub.content).not.toContain('chat log');
    });
  });
});

describe('referenceSearchText', () => {
  it('carries the message text and every attachment description', () => {
    const text = referenceSearchText(
      reference({
        attachments: [
          { kind: 'image', filename: 'a.png', description: 'a cat' },
          { kind: 'voice', filename: 'b.ogg', description: 'hello there' },
        ],
      })
    );

    expect(text).toBe('the original message text\na cat\nhello there');
  });

  it('appends embed text when the caller extracted some', () => {
    expect(referenceSearchText(reference(), 'An embed')).toContain('An embed');
  });

  it('excludes filenames, statuses and content types — metadata is query noise', () => {
    const text = referenceSearchText(
      reference({
        content: '',
        attachments: [
          { kind: 'image', filename: 'photo.png', contentType: 'image/png', status: 'undescribed' },
          { kind: 'file', filename: 'report.pdf', contentType: 'application/pdf' },
        ],
      })
    );

    expect(text).toBe('');
  });

  it('drops empty and whitespace-only pieces', () => {
    expect(referenceSearchText(reference({ content: '   ', attachments: [] }), '  ')).toBe('');
  });
});

describe('referenceFromId', () => {
  const PERSONA = 'persona-uuid-1';
  const PERSONALITY = 'personality-uuid-1';

  it('binds a human quote to their persona id', () => {
    expect(referenceFromId('user', PERSONALITY, PERSONA)).toBe(PERSONA);
  });

  it('binds a sibling character quote to the personality id, not the persona id', () => {
    expect(referenceFromId('character', PERSONALITY, PERSONA)).toBe(PERSONALITY);
  });

  it('emits nothing for the responder own line — it has no roster entry to bind to', () => {
    expect(referenceFromId('assistant', PERSONALITY, PERSONA)).toBeUndefined();
  });

  it('emits nothing for a foreign bot', () => {
    expect(referenceFromId('bot', PERSONALITY, PERSONA)).toBeUndefined();
  });

  it('emits nothing when the id its role calls for is absent', () => {
    expect(referenceFromId('user', PERSONALITY, undefined)).toBeUndefined();
    expect(referenceFromId('character', undefined, PERSONA)).toBeUndefined();
  });
});
