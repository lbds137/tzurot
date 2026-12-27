/**
 * Splits a stored memory's `content` back into its `{user}`/`{assistant}`
 * template parts, and strips `> `-prefixed quote lines from a user turn.
 * Shared by the memory-archive render-pilot tooling and the ai-worker
 * memory-archive split render (docs/proposals/backlog/memory-archive-format.md).
 */

/** One memory's stored content, split back into its template parts. */
export interface SplitMemoryResult {
  user: string;
  assistant: string;
  referenced: string | null;
}

// The stored template is `{user}: <userMessage>\n{assistant}: <aiResponse>`
// (LongTermMemoryService.ts). A live masked probe over a sampled corpus found
// the `[Referenced content: ...]` marker inside the USER part, at its end, in
// every sampled row that carried one — i.e. the stored shape is
// `{user}: <userMessage>\n\n[Referenced content: <text>]\n{assistant}: <aiResponse>`.
// This matches the code path: MemoryPersistenceService's
// `buildContentForEmbedding` appends the block to `contentForStorage` and
// that combined string is passed as `userMessage` into
// LongTermMemoryService's template interpolation, i.e. the block is baked
// into the user segment before the template is applied. The older
// end-of-whole-content shape (`]` as the last character of the entire
// content) is also still recognised, in case it occurs elsewhere.
export const REFERENCED_BLOCK_RE = /\n\n\[Referenced content: ([\s\S]*)\]$/;
export const USER_PREFIX = '{user}: ';
export const ASSISTANT_SEPARATOR = '\n{assistant}: ';
export const FORWARDED_CONTENT_PREFIX = '[Forwarded content: ';
export const FORWARDED_CONTENT_SUFFIX = ']';

const FORWARDED_REFERENCED_BOUNDARY = ']\n\n[Referenced content: ';
const REFERENCED_MARKER_PREFIX = '\n\n[Referenced content: ';

/**
 * Wrap forwarded message text for storage in a memory's user half.
 * Always wraps non-empty text (no idempotency skip) because it is called once
 * at storage time, so forwarding literal `[Forwarded content: x]` round-trips
 * cleanly to `{ kind: 'forward', text: '[Forwarded content: x]' }`.
 */
export function formatForwardedContentForStorage(text: string): string {
  if (text.length === 0) {
    return '';
  }
  return `${FORWARDED_CONTENT_PREFIX}${text}${FORWARDED_CONTENT_SUFFIX}`;
}

/** True when `text` is wrapped in `[Forwarded content: ...]`. */
export function isWrappedForwardedContent(text: string): boolean {
  return text.startsWith(FORWARDED_CONTENT_PREFIX) && text.endsWith(FORWARDED_CONTENT_SUFFIX);
}

function splitUserReferencedBlock(user: string): { user: string; referenced: string } | null {
  if (isWrappedForwardedContent(user)) {
    const boundary = user.indexOf(FORWARDED_REFERENCED_BOUNDARY);
    if (boundary !== -1) {
      return {
        user: user.slice(0, boundary + 1),
        referenced: user.slice(boundary + 1 + REFERENCED_MARKER_PREFIX.length, -1),
      };
    }
    // Fall through to the trailing regex so an unclosed user-typed
    // `[Forwarded content: ...` followed by a real reply referenced block
    // always strips the referenced block fail-closed.
  }
  const userRefMatch = REFERENCED_BLOCK_RE.exec(user);
  if (userRefMatch === null) {
    return null;
  }
  return {
    user: user.slice(0, userRefMatch.index),
    referenced: userRefMatch[1],
  };
}

/**
 * Split a stored memory's `content` back into user text, assistant text, and
 * an optional referenced-content block. Returns `null` when the content does
 * not match the stored template, OR when the separator appears more than
 * once (ambiguous split point) — the caller counts these as `unparseable`
 * and excludes the row.
 */
export function splitMemoryContent(content: string): SplitMemoryResult | null {
  let remainder = content;
  let referenced: string | null = null;

  if (!remainder.startsWith(USER_PREFIX)) {
    return null;
  }
  const separatorIndex = remainder.indexOf(ASSISTANT_SEPARATOR);
  if (separatorIndex === -1) {
    return null;
  }

  // Look for the whole-content block only AFTER the first separator. Matching
  // it against the whole string would start at a user-part block and swallow
  // the separator whenever the assistant reply itself ends in `]`.
  const tailStart = separatorIndex + ASSISTANT_SEPARATOR.length;
  const refMatch = REFERENCED_BLOCK_RE.exec(remainder.slice(tailStart));
  if (refMatch !== null) {
    referenced = refMatch[1];
    remainder = remainder.slice(0, tailStart + refMatch.index);
  }
  // The stored template contains exactly one `\n{assistant}: ` separator, so
  // a second occurrence means the content is ambiguous (typically a user
  // message quoting the template) — the row is excluded as `unparseable`
  // rather than mis-split at an arbitrary boundary.
  if (remainder.includes(ASSISTANT_SEPARATOR, separatorIndex + ASSISTANT_SEPARATOR.length)) {
    return null;
  }

  let user = remainder.slice(USER_PREFIX.length, separatorIndex);
  const assistant = remainder.slice(separatorIndex + ASSISTANT_SEPARATOR.length);

  // The referenced block more commonly sits at the end of the USER part
  // rather than the end of the whole content (see comment above). For a
  // forwarded user half, split only on `]\n\n[Referenced content: ` so an
  // inner literal `\n\n[Referenced content: x]` inside the forwarded body
  // never breaks the outer closing `]`. A single `referenced` field cannot
  // hold two blocks, so a user-part block beside a trailing block is
  // unparseable rather than silently dropping one of them.
  const userRef = splitUserReferencedBlock(user);
  if (userRef !== null) {
    if (referenced !== null) {
      return null;
    }
    referenced = userRef.referenced;
    user = userRef.user;
  }

  return {
    user,
    assistant,
    referenced,
  };
}

/** Whether a segment of a turn is the speaker's own words, a blockquote, or a forwarded message. */
export type SharedSegmentKind = 'spoken' | 'quote' | 'forward';

/** One contiguous segment of a turn classified as spoken, quoted, or forwarded. */
export interface SharedTextSegment {
  kind: SharedSegmentKind;
  text: string;
}

function classifyTurnLine(
  line: string,
  inQuote: boolean
): { kind: 'spoken' | 'quote'; text: string } {
  if (line.startsWith('> ')) {
    return { kind: 'quote', text: line.slice(2) };
  }
  if (line === '>' && inQuote) {
    return { kind: 'quote', text: '' };
  }
  return { kind: 'spoken', text: line };
}

/**
 * Parse a turn into ordered spoken, quote (`> ` / `>>> `), and forward
 * (`[Forwarded content: ...]`) segments.
 *
 * Whole forwarded turns emit a single `'forward'` segment without nested quote
 * splitting. Unclosed or mid-turn `[Forwarded content: ` markers fail closed as
 * `'forward'` so ambiguous forwarded content is never treated as spoken text.
 */
export function parseSharedSegments(text: string): SharedTextSegment[] {
  if (isWrappedForwardedContent(text)) {
    return [
      {
        kind: 'forward',
        text: text.slice(FORWARDED_CONTENT_PREFIX.length, -FORWARDED_CONTENT_SUFFIX.length),
      },
    ];
  }
  if (text.includes(FORWARDED_CONTENT_PREFIX)) {
    return [{ kind: 'forward', text }];
  }
  if (text.length === 0) {
    return [{ kind: 'spoken', text: '' }];
  }

  const lines = text.split('\n');
  const segments: SharedTextSegment[] = [];
  let currentKind: 'spoken' | 'quote' | null = null;
  let buffer: string[] = [];

  const flush = (): void => {
    if (currentKind !== null && buffer.length > 0) {
      segments.push({ kind: currentKind, text: buffer.join('\n') });
    }
    currentKind = null;
    buffer = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('>>> ')) {
      flush();
      segments.push({
        kind: 'quote',
        text: [line.slice(4), ...lines.slice(i + 1)].join('\n'),
      });
      return segments;
    }
    const classified = classifyTurnLine(line, currentKind === 'quote');
    if (classified.kind !== currentKind) {
      flush();
      currentKind = classified.kind;
    }
    buffer.push(classified.text);
  }
  flush();
  return segments;
}

/** True when `text` contains at least one quoted or forwarded segment. */
export function hasSharedTextSegments(text: string | undefined): boolean {
  return text !== undefined && parseSharedSegments(text).some(s => s.kind !== 'spoken');
}

/**
 * Render parsed shared segments using `escapeFn` on every segment's text and
 * wrapping `'quote'`/`'forward'` segments in `<shared_text kind="...">`.
 */
export function renderSharedSegments(
  segments: readonly SharedTextSegment[],
  escapeFn: (s: string) => string,
  joiner = '\n'
): string {
  return segments
    .map(seg => {
      const escaped = escapeFn(seg.text);
      if (seg.kind === 'quote') {
        return `<shared_text kind="quote">${escaped}</shared_text>`;
      }
      if (seg.kind === 'forward') {
        return `<shared_text kind="forward">${escaped}</shared_text>`;
      }
      return escaped;
    })
    .join(joiner);
}

/** Drop `> `-prefixed quote lines from the user side (D1 council rider). */
export function stripQuoteLines(text: string): { text: string; strippedCount: number } {
  const lines = text.split('\n');
  let strippedCount = 0;
  const kept = lines.filter(line => {
    if (line.startsWith('> ')) {
      strippedCount += 1;
      return false;
    }
    return true;
  });
  return { text: kept.join('\n'), strippedCount };
}
