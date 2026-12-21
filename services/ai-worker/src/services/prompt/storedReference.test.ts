/**
 * Unit tests for the durable form of a quoted reference.
 *
 * The round trip through a real database lives in
 * `storedReference.component.test.ts`; this covers the shape decisions the
 * adapter makes on either side of it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', () => ({ createLogger: () => mockLogger }));
import { type ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import { formatAbsoluteTimestamp } from '@tzurot/common-types/utils/dateFormatting';
import { type BuiltAttachment } from './QuoteFormatter.js';
import { renderReference } from './RenderableReference.js';
import {
  buildStoredAttachments,
  fromStoredReference,
  toStoredReference,
} from './storedReference.js';
import { OWN_VOICE_DESCRIPTION } from '../voice/ownVoiceGuard.js';

const liveRef = (overrides: Partial<ReferencedMessage> = {}): ReferencedMessage => ({
  referenceNumber: 2,
  discordMessageId: 'msg-1',
  discordUserId: 'discord-user-1',
  authorUsername: 'alice',
  authorDisplayName: 'Alice',
  authorRole: 'user',
  content: 'the original text',
  embeds: '',
  timestamp: '2026-07-31T12:00:00.000Z',
  locationContext: '<location channel="general"/>',
  ...overrides,
});

const image = (url: string, filename: string, description?: string): BuiltAttachment => ({
  url,
  attachment:
    description !== undefined
      ? { kind: 'image', filename, contentType: 'image/png', description }
      : { kind: 'image', filename, contentType: 'image/png', status: 'undescribed' },
});

describe('toStoredReference', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('collects enrichment for every modality, keyed by attachment URL', () => {
    const stored = toStoredReference(liveRef(), [
      image('https://cdn/a.png', 'a.png', 'a whiteboard'),
      {
        url: 'https://cdn/b.ogg',
        attachment: { kind: 'voice', filename: 'b.ogg', durationSeconds: 3, description: 'hello' },
      },
    ]);

    expect(stored.attachmentEnrichment).toEqual([
      { url: 'https://cdn/a.png', kind: 'image', description: 'a whiteboard' },
      { url: 'https://cdn/b.ogg', kind: 'voice', description: 'hello' },
    ]);
  });

  it('carries authorPersonalityId onto the stored row, and absence stays absent', () => {
    // The id is what lets a replayed quote decide self-vs-sibling by identity
    // instead of by name; dropping it here would make the fix live for exactly
    // one turn.
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(toStoredReference(liveRef({ authorPersonalityId: id }), []).authorPersonalityId).toBe(
      id
    );
    expect(toStoredReference(liveRef(), []).authorPersonalityId).toBeUndefined();
  });

  it('carries sourceChannelId onto the stored row when present and keeps it undefined when absent', () => {
    expect(toStoredReference(liveRef({ sourceChannelId: 'chan-99' }), []).sourceChannelId).toBe(
      'chan-99'
    );
    expect(toStoredReference(liveRef(), []).sourceChannelId).toBeUndefined();
  });

  it('leaves enrichment UNDEFINED when nothing was computed', () => {
    // Not `[]`. Absence has to keep meaning "never computed" — a retryable
    // state — rather than "computed, produced nothing".
    const stored = toStoredReference(liveRef(), [image('https://cdn/a.png', 'a.png')]);

    expect(stored.attachmentEnrichment).toBeUndefined();
  });

  it('stores the RAW authorRole, never the derived one', () => {
    // The derived role depends on which personalities are visible in the
    // history of the turn doing the rendering. Freezing this turn's answer
    // would make a sibling persona's quote read as the responder's own line
    // for as long as the row survives.
    const stored = toStoredReference(liveRef({ authorRole: 'assistant' }), []);

    expect(stored.authorRole).toBe('assistant');
    expect(stored).not.toHaveProperty('role');
  });

  it('does not store isDeduplicated — replay decides that for itself', () => {
    const stored = toStoredReference(liveRef({ isDeduplicated: true }), []);

    expect(stored).not.toHaveProperty('isDeduplicated');
  });

  it('carries the author Discord id across, so replay can resolve the persona', () => {
    const stored = toStoredReference(liveRef(), []);

    expect(stored.authorDiscordId).toBe('discord-user-1');
  });

  it('drops enrichment with no URL to key it by, and says so', () => {
    // Reachable: the dependency step synthesizes `originalUrl: ''` when a
    // transcription result carries no attachment URL, and that entry reaches
    // the deduped path's orphan tail. Persisting it would write a row nothing
    // at replay could ever correlate — a key that matches every attachment or
    // none, depending on the reader.
    const stored = toStoredReference(
      liveRef(),
      [{ url: '', attachment: { kind: 'voice', filename: 'x.ogg', description: 'orphaned' } }],
      'req-keyless-3'
    );

    expect(stored.attachmentEnrichment).toBeUndefined();
    // Silence is the habit this change exists to break: it reached the prompt
    // and will not survive replay, so the log is the only place that shows up —
    // carrying the request id, or the log names no owner for the lost work.
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'req-keyless-3',
        kind: 'voice',
        file: { extension: 'ogg', nameLength: 5 },
      }),
      expect.stringContaining('no attachment URL')
    );
  });

  it('drops enrichment on a file, which has nowhere to render it', () => {
    const stored = toStoredReference(liveRef(), [
      { url: 'https://cdn/c.zip', attachment: { kind: 'file', filename: 'c.zip' } },
    ]);

    expect(stored.attachmentEnrichment).toBeUndefined();
  });
});

describe('buildStoredAttachments', () => {
  const base = {
    discordMessageId: 'msg-1',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    content: 'text',
    timestamp: '2026-07-31T12:00:00.000Z',
    locationContext: '',
  };

  it('correlates by URL, so two attachments sharing a filename stay distinct', () => {
    // The predecessor matched by filename and could not tell these apart — one
    // description would have been rendered against both pictures.
    const rendered = buildStoredAttachments({
      ...base,
      attachments: [
        { url: 'https://cdn/1/image.png', contentType: 'image/png', name: 'image.png' },
        { url: 'https://cdn/2/image.png', contentType: 'image/png', name: 'image.png' },
      ],
      attachmentEnrichment: [
        { url: 'https://cdn/2/image.png', kind: 'image', description: 'the SECOND one' },
      ],
    });

    expect(rendered).toEqual([
      { kind: 'image', filename: 'image.png', contentType: 'image/png', status: 'undescribed' },
      {
        kind: 'image',
        filename: 'image.png',
        contentType: 'image/png',
        description: 'the SECOND one',
      },
    ]);
  });

  it('renders an orphaned transcript as voice, not as a picture', () => {
    // Enrichment whose attachment row is gone still renders — it is paid work —
    // and it renders under the modality recorded when it was built.
    const rendered = buildStoredAttachments({
      ...base,
      attachments: [],
      attachmentEnrichment: [
        { url: 'https://cdn/vanished.ogg', kind: 'voice', description: 'ORPHAN_TRANSCRIPT' },
      ],
    });

    expect(rendered).toEqual([{ kind: 'voice', description: 'ORPHAN_TRANSCRIPT' }]);
  });

  it('names the absence when an attachment has no enrichment', () => {
    const rendered = buildStoredAttachments({
      ...base,
      attachments: [{ url: 'https://cdn/a.ogg', contentType: 'audio/ogg', isVoiceMessage: true }],
    });

    expect(rendered).toEqual([
      { kind: 'voice', filename: undefined, contentType: 'audio/ogg', status: 'untranscribed' },
    ]);
  });

  it('renders the static own-voice description on replay, even when a real transcript survived in storage', () => {
    // Design decision #4 (the render-side belt-and-suspenders): a row
    // persisted BEFORE this guard existed can still carry a real STT
    // transcript in attachmentEnrichment. Replay must not let it back into
    // the prompt just because it survived storage.
    const rendered = buildStoredAttachments({
      ...base,
      authorRole: 'assistant',
      attachments: [
        {
          url: 'https://cdn/own-voice.ogg',
          contentType: 'audio/ogg',
          isVoiceMessage: true,
          duration: 4,
        },
      ],
      attachmentEnrichment: [
        { url: 'https://cdn/own-voice.ogg', kind: 'voice', description: 'a stale real transcript' },
      ],
    });

    expect(rendered).toEqual([
      {
        kind: 'voice',
        filename: undefined,
        contentType: 'audio/ogg',
        durationSeconds: 4,
        description: OWN_VOICE_DESCRIPTION,
      },
    ]);
  });

  it('renders the static own-voice description even with no enrichment at all — never "untranscribed"', () => {
    const rendered = buildStoredAttachments({
      ...base,
      authorRole: 'assistant',
      attachments: [
        { url: 'https://cdn/own-voice.ogg', contentType: 'audio/ogg', isVoiceMessage: true },
      ],
    });

    expect(rendered).toEqual([
      {
        kind: 'voice',
        filename: undefined,
        contentType: 'audio/ogg',
        description: OWN_VOICE_DESCRIPTION,
      },
    ]);
  });

  it('redacts an own-persona plain webm to the own-voice description, with no source marker', () => {
    // The replayed plain WebM would otherwise carry source="shared-file" from
    // renderableFor; the own-persona redaction at the end of this adapter must
    // drop it, and the stored transcript must not survive.
    const rendered = buildStoredAttachments({
      ...base,
      authorRole: 'assistant',
      attachments: [
        {
          url: 'https://cdn/own-persona.webm',
          contentType: 'video/webm',
          name: 'own-persona.webm',
          duration: 4,
        },
      ],
      attachmentEnrichment: [
        {
          url: 'https://cdn/own-persona.webm',
          kind: 'voice',
          description: 'a stale transcript of a plain webm',
        },
      ],
    });

    expect(rendered).toHaveLength(1);
    expect(rendered[0]).not.toHaveProperty('source');
    expect(rendered[0]).toEqual({
      kind: 'voice',
      filename: 'own-persona.webm',
      contentType: 'video/webm',
      durationSeconds: 4,
      description: OWN_VOICE_DESCRIPTION,
    });
  });

  it('carries source="link-preview" through for a stored embed-preview image', () => {
    // Provenance is a producer flag on the stored `attachments` row, same as
    // the live path — a stored embed-preview attachment must not replay as an
    // ordinary uploaded image.
    const rendered = buildStoredAttachments({
      ...base,
      attachments: [
        {
          url: 'https://cdn/embed-1-image.png',
          contentType: 'image/png',
          name: 'embed-1-image.png',
          isEmbedPreview: true,
        },
      ],
      attachmentEnrichment: [
        {
          url: 'https://cdn/embed-1-image.png',
          kind: 'image',
          description: 'a still from the video',
        },
      ],
    });

    expect(rendered).toEqual([
      {
        kind: 'image',
        filename: 'embed-1-image.png',
        contentType: 'image/png',
        source: 'link-preview',
        description: 'a still from the video',
      },
    ]);
  });

  it('carries spoiler="true" through for a stored spoilered image', () => {
    // Twin of the link-preview case above: the spoiler flag is a producer flag
    // on the stored `attachments` row, same as the live path.
    const rendered = buildStoredAttachments({
      ...base,
      attachments: [
        {
          url: 'https://cdn/SPOILER_cat.png',
          contentType: 'image/png',
          name: 'SPOILER_cat.png',
          isSpoiler: true,
        },
      ],
      attachmentEnrichment: [
        {
          url: 'https://cdn/SPOILER_cat.png',
          kind: 'image',
          description: 'a cat',
        },
      ],
    });

    expect(rendered).toEqual([
      {
        kind: 'image',
        filename: 'SPOILER_cat.png',
        contentType: 'image/png',
        spoiler: true,
        description: 'a cat',
      },
    ]);
  });

  it('leaves a non-assistant reference unchanged (authorRole absent, N/A case)', () => {
    const rendered = buildStoredAttachments({
      ...base,
      attachments: [
        { url: 'https://cdn/user-voice.ogg', contentType: 'audio/ogg', isVoiceMessage: true },
      ],
      attachmentEnrichment: [
        { url: 'https://cdn/user-voice.ogg', kind: 'voice', description: 'a real user transcript' },
      ],
    });

    expect(rendered).toEqual([
      {
        kind: 'voice',
        filename: undefined,
        contentType: 'audio/ogg',
        description: 'a real user transcript',
      },
    ]);
  });

  it('replays a plain video/webm reference attachment as voice when a stored transcript exists', () => {
    // A voice recording re-uploaded as a plain file — no isVoiceMessage flag —
    // survives replay as `voice` because the STORED transcript is present,
    // not because anything here re-sniffs the bytes: `renderableFor` promotes
    // a plain `video/webm` to voice exactly when a description arrived.
    const rendered = buildStoredAttachments({
      ...base,
      attachments: [
        { url: 'https://cdn/plain.webm', contentType: 'video/webm', name: 'plain.webm' },
      ],
      attachmentEnrichment: [
        { url: 'https://cdn/plain.webm', kind: 'voice', description: 'hello there' },
      ],
    });

    expect(rendered).toEqual([
      {
        kind: 'voice',
        filename: 'plain.webm',
        contentType: 'video/webm',
        source: 'shared-file',
        description: 'hello there',
      },
    ]);
  });

  it('round-trips a plain video/webm rendered as voice through toStoredReference and back', () => {
    // The two functions that must agree about the durable shape are the two
    // functions in this file — this pins that a `voice`-kind built element
    // whose identity carries a `video/webm` contentType survives the write
    // and the replay as the same single voice element, never a duplicate and
    // never demoted back to a file.
    const built: BuiltAttachment[] = [
      {
        url: 'https://cdn/plain.webm',
        attachment: {
          kind: 'voice',
          filename: 'plain.webm',
          contentType: 'video/webm',
          description: 'hello there',
        },
      },
    ];
    const stored = toStoredReference(liveRef(), built);

    const replayed = buildStoredAttachments({
      ...base,
      attachments: [
        { url: 'https://cdn/plain.webm', contentType: 'video/webm', name: 'plain.webm' },
      ],
      attachmentEnrichment: stored.attachmentEnrichment,
    });

    expect(replayed).toEqual([
      {
        kind: 'voice',
        filename: 'plain.webm',
        contentType: 'video/webm',
        source: 'shared-file',
        description: 'hello there',
      },
    ]);
  });
});

describe('fromStoredReference', () => {
  const stored = {
    discordMessageId: 'msg-1',
    authorUsername: 'alice',
    authorDisplayName: 'Alice',
    content: 'text',
    timestamp: '2026-07-31T12:00:00.000Z',
    locationContext: '<location channel="general"/>',
  };

  // A quote older than seven days renders with no clock at all, so a fixture
  // separated only by the hour renders identically in both zones. This one
  // moves the rendered DATE between them.
  const ZONED_TIMESTAMP = '2026-01-15T02:00:00.000Z';

  it('never numbers a replayed quote — there is no marker to point at', () => {
    expect(fromStoredReference({ ref: stored, personalityName: 'Ref Bot' }).number).toBeUndefined();
  });

  it('prefers the hydrated persona name over the Discord display name', () => {
    const renderable = fromStoredReference({
      ref: { ...stored, resolvedPersonaName: 'Alicia', resolvedPersonaId: 'persona-9' },
      personalityName: 'Ref Bot',
    });

    expect(renderable.from).toBe('Alicia');
    expect(renderable.fromId).toBe('persona-9');
  });

  it('derives the role from the DISCORD name, not the hydrated persona name', () => {
    // A human whose persona name collides with the responding personality must
    // not be promoted to assistant by hydration...
    const collision = fromStoredReference({
      ref: { ...stored, resolvedPersonaName: 'Ref Bot', resolvedPersonaId: 'persona-9' },
      personalityName: 'Ref Bot',
    });
    expect(collision.from).toBe('Ref Bot');
    expect(collision.role).toBe('user');

    // ...and a webhook line (Discord display name IS the character name, no
    // persona resolves for a webhook id) still self-matches.
    const ownLine = fromStoredReference({
      ref: { ...stored, authorUsername: 'ref-bot', authorDisplayName: 'Ref Bot' },
      personalityName: 'Ref Bot',
    });
    expect(ownLine.role).toBe('assistant');
  });

  it('binds a sibling character quote to its personality id, not a persona id', () => {
    const SELF = '11111111-2222-4333-8444-555555555555';
    const SIBLING = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    const renderable = fromStoredReference({
      ref: {
        ...stored,
        authorRole: 'assistant',
        authorDisplayName: 'Ha-Shem',
        authorPersonalityId: SIBLING,
        // Hydration can resolve a persona for the author id; under a
        // non-user role that id is the wrong space, so it must not win.
        resolvedPersonaId: 'persona-9',
      },
      personalityName: 'Ref Bot',
      responderPersonalityId: SELF,
    });

    expect(renderable.role).toBe('character');
    expect(renderable.fromId).toBe(SIBLING);
  });

  it('reads the responder own replayed line as assistant, with no from_id', () => {
    const SELF = '11111111-2222-4333-8444-555555555555';

    const renderable = fromStoredReference({
      ref: { ...stored, authorRole: 'assistant', authorPersonalityId: SELF },
      // A name that matches NOTHING, so only the id can produce `assistant`.
      personalityName: 'Ref Bot',
      responderPersonalityId: SELF,
    });

    expect(renderable.role).toBe('assistant');
    expect(renderable.fromId).toBeUndefined();
  });

  it('suppresses a pre-XML location block rather than rendering it as prose', () => {
    const renderable = fromStoredReference({
      ref: {
        ...stored,
        locationContext: '**Server**: Test\nThis conversation is taking place in #x',
      },
      personalityName: 'Ref Bot',
    });

    expect(renderable.locationContext).toBeUndefined();
  });

  it('threads the caller timezone into the rendered quote time', () => {
    // Fixture validity: were these two renderings equal, the assertions below
    // would pass with the threading deleted.
    expect(formatAbsoluteTimestamp(ZONED_TIMESTAMP, 'Europe/London')).not.toBe(
      formatAbsoluteTimestamp(ZONED_TIMESTAMP, 'America/New_York')
    );

    const renderable = fromStoredReference({
      ref: { ...stored, timestamp: ZONED_TIMESTAMP },
      personalityName: 'Ref Bot',
      timezone: 'Europe/London',
    });

    expect(renderable.time).toBe(formatAbsoluteTimestamp(ZONED_TIMESTAMP, 'Europe/London'));
    // The shared fallback zone, which the threaded value must beat.
    expect(renderable.time).not.toBe(formatAbsoluteTimestamp(ZONED_TIMESTAMP, 'America/New_York'));
  });

  it('leaves an absent timezone absent rather than defaulting it locally', () => {
    const renderable = fromStoredReference({
      ref: { ...stored, timestamp: ZONED_TIMESTAMP },
      personalityName: 'Ref Bot',
    });

    // Identical to a bare call: the absent zone reaches `formatAbsoluteTimestamp`
    // still absent, and only that shared resolution supplies a default.
    expect(renderable.time).toBe(formatAbsoluteTimestamp(ZONED_TIMESTAMP));
    expect(renderable.time).not.toBe(formatAbsoluteTimestamp(ZONED_TIMESTAMP, 'Europe/London'));
  });

  it('renders byte-stable quote bytes across an advancing wall clock', () => {
    // History-tier premise, pinned at the tier boundary (TASK-1560 Cause B):
    // a replayed quote renders inside <chat_log> / <prior_conversations>, the
    // FROZEN prefix of the prompt. Two renders of the same row minutes apart
    // must be byte-identical, or every passing minute busts the provider
    // prompt cache. The relative form (promptTime) fails exactly this — the
    // mutation check is reverting `storedReference.ts` to `promptTime`.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
      const renderable = fromStoredReference({
        ref: { ...stored, timestamp: '2026-12-01T12:00:00.000Z' },
        personalityName: 'Ref Bot',
      });
      const first = renderReference(renderable);

      vi.setSystemTime(new Date('2026-12-02T12:05:00Z'));
      const second = renderReference(
        fromStoredReference({
          ref: { ...stored, timestamp: '2026-12-01T12:00:00.000Z' },
          personalityName: 'Ref Bot',
        })
      );

      expect(second).toBe(first);
      // The absolute shape reached the attribute — no relative clause, and the
      // fixture's date is in the bytes.
      expect(first).toMatch(/t="2026-12-01 \([A-Za-z]{3}\) \d{2}:\d{2}"/);
      expect(first).not.toMatch(/ ago/);
    } finally {
      vi.useRealTimers();
    }
  });
});
