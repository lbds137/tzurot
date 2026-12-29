/**
 * Pure text-matching and stored-quote extraction helpers for cutting deleted
 * messages' quoted text out of stored exchange memories and pending rows.
 *
 * Extracted from `cutQuotedTextFromMemories.ts` to keep the DB orchestration
 * module within ESLint's line budget. Pinned by `quoteTextMatch.test.ts` and
 * `cutQuotedTextFromMemories.test.ts`.
 */

/**
 * Minimum normalized length required before substring containment is used.
 * Shorter deleted quotes ("ok", "yes") match only an entire normalized window
 * so a still-live quote that merely contains the short phrase stays intact.
 * When a quoting row's stored snapshot carries `attachmentEnrichment`, the
 * joined `content + descriptions` needle matches that enriched segment too.
 */
const MIN_CONTAINMENT_NEEDLE_LENGTH = 40;

const USER_PREFIX = '{user}: ';
const ASSISTANT_SEPARATOR = '\n{assistant}: ';
const REFERENCED_BLOCK_MARKER = '\n\n[Referenced content: ';
const FORWARDED_CONTENT_PREFIX = '[Forwarded content: ';
const FORWARDED_REFERENCED_BOUNDARY = ']\n\n[Referenced content: ';

/** One deleted message quoted by a surviving history row, with its stored snapshot text(s). */
export interface StoredQuotedReference {
  readonly discordMessageId: string;
  readonly storedTexts: readonly string[];
}

/** Normalized needle used to match one deleted quote against reference segments. */
export interface DeletedNeedle {
  readonly normalized: string;
  readonly segmentCount: number;
  readonly matchByContainment: boolean;
}

function extractEnrichmentDescriptions(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const descriptions: string[] = [];
  for (const item of raw) {
    if (item !== null && typeof item === 'object') {
      const desc = (item as Record<string, unknown>).description;
      if (typeof desc === 'string') {
        const trimmed = desc.trim();
        if (trimmed.length > 0) {
          descriptions.push(trimmed);
        }
      }
    }
  }
  return descriptions;
}

function extractStoredTexts(record: Record<string, unknown>): string[] {
  const storedTexts: string[] = [];
  const content = typeof record.content === 'string' ? record.content.trim() : '';
  if (content.length > 0) {
    storedTexts.push(content);
  }
  const descriptions = extractEnrichmentDescriptions(record.attachmentEnrichment);
  if (descriptions.length > 0) {
    const parts = content.length > 0 ? [content, ...descriptions] : descriptions;
    storedTexts.push(parts.join('\n'));
  }
  return storedTexts;
}

function readReferencedMessages(messageMetadata: unknown): unknown[] {
  if (messageMetadata === null || typeof messageMetadata !== 'object') {
    return [];
  }
  const refs = (messageMetadata as Record<string, unknown>).referencedMessages;
  return Array.isArray(refs) ? refs : [];
}

function extractStoredEntry(
  entry: unknown,
  deletedIdSet: ReadonlySet<string>
): StoredQuotedReference | null {
  if (entry === null || typeof entry !== 'object') {
    return null;
  }
  const record = entry as Record<string, unknown>;
  const id = record.discordMessageId;
  if (typeof id !== 'string' || !deletedIdSet.has(id)) {
    return null;
  }
  return { discordMessageId: id, storedTexts: extractStoredTexts(record) };
}

function extractStoredEntryByAuthor(
  entry: unknown,
  authorDiscordId: string
): StoredQuotedReference | null {
  if (entry === null || typeof entry !== 'object') {
    return null;
  }
  const record = entry as Record<string, unknown>;
  if (record.authorDiscordId !== authorDiscordId) {
    return null;
  }
  const discordMessageId =
    typeof record.discordMessageId === 'string' ? record.discordMessageId : '';
  return { discordMessageId, storedTexts: extractStoredTexts(record) };
}

/**
 * Extract stored quote snapshots matching `deletedIdSet` from a quoting row's
 * `message_metadata.referencedMessages` JSONB blob before `removeStoredQuotes`
 * strips them.
 */
export function extractQuotedReferences(
  messageMetadata: unknown,
  deletedIdSet: ReadonlySet<string>
): StoredQuotedReference[] {
  const matched: StoredQuotedReference[] = [];
  for (const entry of readReferencedMessages(messageMetadata)) {
    const parsed = extractStoredEntry(entry, deletedIdSet);
    if (parsed !== null) {
      matched.push(parsed);
    }
  }
  return matched;
}

/**
 * Extract stored quote snapshots authored by `authorDiscordId` from a quoting
 * row's `message_metadata.referencedMessages` JSONB blob before
 * `removeStoredQuotesByAuthor` strips them. Returns `[]` when `authorDiscordId`
 * is empty. Pinned in `quoteTextMatch.test.ts`.
 */
export function extractQuotedReferencesByAuthor(
  messageMetadata: unknown,
  authorDiscordId: string
): StoredQuotedReference[] {
  if (authorDiscordId.length === 0) {
    return [];
  }
  const matched: StoredQuotedReference[] = [];
  for (const entry of readReferencedMessages(messageMetadata)) {
    const parsed = extractStoredEntryByAuthor(entry, authorDiscordId);
    if (parsed !== null) {
      matched.push(parsed);
    }
  }
  return matched;
}

/** Collapse whitespace runs so line-wrap and spacing differences still match. */
function normalizeForMatch(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** Build deduplicated, non-empty matching needles from raw deleted-quote texts. */
export function buildNeedles(texts: readonly string[]): DeletedNeedle[] {
  const seen = new Set<string>();
  const needles: DeletedNeedle[] = [];
  for (const text of texts) {
    const normalized = normalizeForMatch(text);
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    needles.push({
      normalized,
      segmentCount: text.trim().split('\n\n').length,
      matchByContainment: normalized.length >= MIN_CONTAINMENT_NEEDLE_LENGTH,
    });
  }
  return needles;
}

function matchesNeedle(windowText: string, needle: DeletedNeedle): boolean {
  const normalizedWindow = normalizeForMatch(windowText);
  return needle.matchByContainment
    ? normalizedWindow.includes(needle.normalized)
    : normalizedWindow === needle.normalized;
}

/**
 * Drop every `\n\n`-joined segment (or contiguous window matching a
 * multi-paragraph deleted quote) matching a needle: exact normalized equality
 * for needles under 40 characters, or normalized substring containment at 40+.
 */
function dropMatchingSegments(blockBody: string, needles: readonly DeletedNeedle[]): string[] {
  const segments = blockBody.split('\n\n');
  const dropped = new Set<number>();

  for (const needle of needles) {
    const width = needle.segmentCount;
    for (let i = 0; i + width <= segments.length; i++) {
      const windowText = segments.slice(i, i + width).join(' ');
      if (matchesNeedle(windowText, needle)) {
        for (let offset = 0; offset < width; offset++) {
          dropped.add(i + offset);
        }
      }
    }
  }

  return segments.filter((_, index) => !dropped.has(index));
}

function referencedBlockStart(section: string): number {
  if (!section.endsWith(']')) {
    return -1;
  }
  if (section.startsWith(FORWARDED_CONTENT_PREFIX)) {
    const idx = section.indexOf(FORWARDED_REFERENCED_BOUNDARY);
    if (idx !== -1) {
      return idx + 1;
    }
    // Fall through so an unclosed user-typed `[Forwarded content: ...` followed
    // by a real trailing referenced block still participates in deletion cuts.
  }
  return section.lastIndexOf(REFERENCED_BLOCK_MARKER);
}

/**
 * Cut matching segments from a section's trailing `[Referenced content: ...]`
 * block starting at `blockStart`.
 */
function cutReferencedBlock(
  section: string,
  blockStart: number,
  needles: readonly DeletedNeedle[]
): string {
  const lastStart = section.lastIndexOf(REFERENCED_BLOCK_MARKER);
  if (section.startsWith(FORWARDED_CONTENT_PREFIX) && lastStart > blockStart) {
    // Ambiguous forward whose body also held `]\n\n[Referenced content: ` before
    // a real outer block (or an outer block containing a nested marker): test
    // needles against the last outer block first, and if nothing matched there,
    // fall through to check from `blockStart` so earlier deleted segments are
    // never left behind.
    const outerBody = section.slice(lastStart + REFERENCED_BLOCK_MARKER.length, -1);
    const outerSegments = outerBody.split('\n\n');
    const outerSurvivors = dropMatchingSegments(outerBody, needles);
    if (outerSurvivors.length < outerSegments.length) {
      // Deliberately slices at `blockStart` (over-cutting everything between
      // `blockStart` and `lastStart`) to fail closed on privacy so deleted
      // quote text can never survive an ambiguous nested-marker forward.
      const prefix = section.slice(0, blockStart);
      if (outerSurvivors.length === 0) {
        return prefix;
      }
      return `${prefix}${REFERENCED_BLOCK_MARKER}${outerSurvivors.join('\n\n')}]`;
    }
  }

  const blockBody = section.slice(blockStart + REFERENCED_BLOCK_MARKER.length, -1);
  const blockSegments = blockBody.split('\n\n');
  const survivors = dropMatchingSegments(blockBody, needles);
  if (survivors.length === blockSegments.length) {
    return section;
  }
  const prefix = section.slice(0, blockStart);
  if (survivors.length === 0) {
    return prefix;
  }
  return `${prefix}${REFERENCED_BLOCK_MARKER}${survivors.join('\n\n')}]`;
}

/**
 * Cut deleted quote segments out of a stored exchange (`{user}: ...\n{assistant}: ...`).
 * Recognizes the primary user-half trailing block (`MemoryPersistenceService.ts` /
 * `LongTermMemoryService.ts`) and falls back to a legacy assistant-tail block when
 * the user half has none. Returns the input unchanged when off-template, ambiguous,
 * or no segment matched.
 */
export function cutQuotedTextFromExchange(text: string, needles: readonly DeletedNeedle[]): string {
  if (!text.startsWith(USER_PREFIX)) {
    return text;
  }
  const sepIndex = text.indexOf(ASSISTANT_SEPARATOR);
  if (sepIndex === -1) {
    return text;
  }
  const assistantStart = sepIndex + ASSISTANT_SEPARATOR.length;
  if (text.includes(ASSISTANT_SEPARATOR, assistantStart)) {
    return text;
  }

  const userSection = text.slice(USER_PREFIX.length, sepIndex);
  const assistantSection = text.slice(assistantStart);
  const userBlockStart = referencedBlockStart(userSection);
  const assistantBlockStart = referencedBlockStart(assistantSection);

  // Ambiguous when both halves carry a trailing referenced block.
  if (userBlockStart !== -1 && assistantBlockStart !== -1) {
    return text;
  }
  if (userBlockStart !== -1) {
    const rewrittenUser = cutReferencedBlock(userSection, userBlockStart, needles);
    return `${USER_PREFIX}${rewrittenUser}${ASSISTANT_SEPARATOR}${assistantSection}`;
  }
  if (assistantBlockStart !== -1) {
    const rewrittenAssistant = cutReferencedBlock(assistantSection, assistantBlockStart, needles);
    return `${USER_PREFIX}${userSection}${ASSISTANT_SEPARATOR}${rewrittenAssistant}`;
  }
  return text;
}
