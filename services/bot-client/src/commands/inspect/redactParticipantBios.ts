/**
 * Redacts other human participants' `<about>` persona descriptions out of
 * `/inspect` diagnostic payloads for non-bot-owner viewers.
 *
 * `ParticipantFormatter.ts` in ai-worker renders human participants as
 * `<participant id="${escapeXml(info.personaId)}"...>...</participant>` with
 * an inner `<about source="user_input">...</about>`, and renders sibling AI
 * characters in distinct `<character_participant ...>` elements.
 *
 * Uses deterministic linear string scanning over an ASCII-folded shadow copy
 * (preserving 1:1 UTF-16 code unit indices into the original string) rather
 * than tag-stripping regexes.
 *
 * Only `assembledPrompt.messages` is scanned; the model output fields
 * (`thinkingContent`, `rawContent`, `finalContent`) are not.
 */

import type { DiagnosticPayload } from '@tzurot/common-types/types/diagnostic';

/** Sentinel text replacing redacted participant `<about>` bodies. */
export const REDACTED_PARTICIPANT_BIO = '[REDACTED — participant persona hidden]';

const PARTICIPANT_TAG = 'participant';
const ABOUT_TAG = 'about';

function isTagWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Fold ASCII uppercase letters to lowercase while keeping exact 1:1 UTF-16
 * index alignment with `text` (unlike `String.prototype.toLowerCase`, which
 * expands characters such as U+0130 into two code units).
 */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, ch => ch.toLowerCase());
}

/**
 * Locate the next `<${tagName}` opening tag whose name ends at whitespace or
 * `>`, starting at `fromIndex`. Returns the index of `<`, or -1 if none.
 */
export function findOpeningTag(lower: string, tagName: string, fromIndex: number): number {
  const prefix = `<${tagName}`;
  let searchFrom = fromIndex;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(prefix, searchFrom);
    if (idx === -1) {
      return -1;
    }
    const afterName = idx + prefix.length;
    if (afterName < lower.length) {
      const nextCh = lower[afterName];
      if (nextCh === '>' || isTagWhitespace(nextCh)) {
        return idx;
      }
    }
    searchFrom = idx + 1;
  }
  return -1;
}

interface TagSpan {
  start: number;
  end: number;
}

/**
 * Locate the next `</${tagName}>` closing tag (allowing optional whitespace
 * before `>`), starting at `fromIndex`.
 */
export function findClosingTag(lower: string, tagName: string, fromIndex: number): TagSpan | null {
  const prefix = `</${tagName}`;
  let searchFrom = fromIndex;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(prefix, searchFrom);
    if (idx === -1) {
      return null;
    }
    let pos = idx + prefix.length;
    while (pos < lower.length && isTagWhitespace(lower[pos])) {
      pos += 1;
    }
    if (pos < lower.length && lower[pos] === '>') {
      return { start: idx, end: pos + 1 };
    }
    searchFrom = idx + 1;
  }
  return null;
}

interface ParsedAttribute {
  name: string;
  value: string | null;
  nextIndex: number;
  malformed: boolean;
}

/**
 * Parse one XML attribute starting at `startIndex` (already positioned on the
 * first character of the attribute name). Double-quoted `id="..."` attributes
 * return their string value; malformed/unterminated quotes set `malformed: true`.
 */
function readAttribute(
  openTagInner: string,
  openTagInnerLower: string,
  startIndex: number
): ParsedAttribute {
  const len = openTagInner.length;
  let i = startIndex;

  while (
    i < len &&
    !isTagWhitespace(openTagInner[i]) &&
    openTagInner[i] !== '=' &&
    openTagInner[i] !== '/'
  ) {
    i += 1;
  }
  const nameEnd = i;
  const name = openTagInnerLower.slice(startIndex, nameEnd);

  while (i < len && isTagWhitespace(openTagInner[i])) {
    i += 1;
  }
  if (i >= len || openTagInner[i] !== '=') {
    return { name, value: null, nextIndex: nameEnd, malformed: false };
  }
  i += 1; // consume '='

  while (i < len && isTagWhitespace(openTagInner[i])) {
    i += 1;
  }
  if (i >= len) {
    return { name, value: null, nextIndex: i, malformed: true };
  }

  const quote = openTagInner[i];
  if (quote === '"' || quote === "'") {
    const valStart = i + 1;
    const valEnd = openTagInner.indexOf(quote, valStart);
    if (valEnd === -1) {
      return { name, value: null, nextIndex: len, malformed: true };
    }
    const value = quote === '"' ? openTagInner.slice(valStart, valEnd) : null;
    return { name, value, nextIndex: valEnd + 1, malformed: false };
  }

  // Unquoted token: advance past it without matching as an XML id="..." value.
  while (i < len && !isTagWhitespace(openTagInner[i])) {
    i += 1;
  }
  return { name, value: null, nextIndex: i, malformed: false };
}

/**
 * Extract the `id="..."` attribute from the inner slice of a `<participant ...>`
 * opening tag (between `<participant` and `>`). Requires leading whitespace
 * before the attribute name so `data-id="..."` does not match, and returns
 * `null` when missing, malformed, or duplicated.
 */
function extractParticipantId(openTagInner: string): string | null {
  const openTagInnerLower = asciiLower(openTagInner);
  const len = openTagInner.length;
  let i = 0;
  let foundId: string | null = null;

  while (i < len) {
    if (!isTagWhitespace(openTagInner[i])) {
      return null;
    }
    while (i < len && isTagWhitespace(openTagInner[i])) {
      i += 1;
    }
    if (i >= len || openTagInner[i] === '/') {
      break;
    }

    const attr = readAttribute(openTagInner, openTagInnerLower, i);
    if (attr.malformed) {
      return null;
    }
    if (attr.name === 'id') {
      if (attr.value === null || foundId !== null) {
        return null;
      }
      foundId = attr.value;
    }
    i = attr.nextIndex;
  }

  return foundId;
}

/**
 * Redact the inner body of every `<about ...>...</about>` inside a single
 * `<participant>` block body, preserving the `<about ...>` opening tag and
 * `</about>` closing tag. If `</about>` is absent (truncated), replaces from
 * the opening tag's `>` to the end of `blockBody`.
 */
function redactAboutBodies(blockBody: string, blockBodyLower: string): string {
  const out: string[] = [];
  let cursor = 0;

  while (cursor < blockBody.length) {
    const aboutStart = findOpeningTag(blockBodyLower, ABOUT_TAG, cursor);
    if (aboutStart === -1) {
      out.push(blockBody.slice(cursor));
      break;
    }

    const aboutOpenEnd = blockBody.indexOf('>', aboutStart + 1 + ABOUT_TAG.length);
    if (aboutOpenEnd === -1) {
      out.push(blockBody.slice(cursor));
      break;
    }

    out.push(blockBody.slice(cursor, aboutOpenEnd + 1));
    out.push(REDACTED_PARTICIPANT_BIO);

    const closeAbout = findClosingTag(blockBodyLower, ABOUT_TAG, aboutOpenEnd + 1);
    if (closeAbout === null) {
      break;
    }

    out.push(blockBody.slice(closeAbout.start, closeAbout.end));
    cursor = closeAbout.end;
  }

  return out.join('');
}

interface ParticipantBlockBounds {
  bodyEnd: number;
  blockEnd: number;
  closeTag: TagSpan | null;
}

function resolveParticipantBlockBounds(
  closeTag: TagSpan | null,
  nextOpenStart: number,
  textLength: number
): ParticipantBlockBounds {
  if (closeTag !== null && (nextOpenStart === -1 || closeTag.start < nextOpenStart)) {
    return { bodyEnd: closeTag.start, blockEnd: closeTag.end, closeTag };
  }
  const truncatedEnd = nextOpenStart !== -1 ? nextOpenStart : textLength;
  return { bodyEnd: truncatedEnd, blockEnd: truncatedEnd, closeTag: null };
}

interface ParticipantScanInput {
  text: string;
  lower: string;
  viewerPersonaIds: ReadonlySet<string>;
}

interface ParticipantBlockResult {
  rendered: string;
  nextCursor: number;
}

/**
 * Process a single `<participant ...>` element starting at `openStart`, with
 * its opening tag closing `>` at `openTagEnd`.
 */
function processParticipantBlock(
  input: ParticipantScanInput,
  openStart: number,
  openTagEnd: number
): ParticipantBlockResult {
  const { text, lower, viewerPersonaIds } = input;
  if (text[openTagEnd - 1] === '/') {
    return {
      rendered: text.slice(openStart, openTagEnd + 1),
      nextCursor: openTagEnd + 1,
    };
  }

  const openTagInner = text.slice(openStart + 1 + PARTICIPANT_TAG.length, openTagEnd);
  const participantId = extractParticipantId(openTagInner);

  const bodyStart = openTagEnd + 1;
  const bounds = resolveParticipantBlockBounds(
    findClosingTag(lower, PARTICIPANT_TAG, bodyStart),
    findOpeningTag(lower, PARTICIPANT_TAG, bodyStart),
    text.length
  );

  if (participantId !== null && viewerPersonaIds.has(participantId)) {
    return {
      rendered: text.slice(openStart, bounds.blockEnd),
      nextCursor: bounds.blockEnd,
    };
  }

  const redactedBody = redactAboutBodies(
    text.slice(bodyStart, bounds.bodyEnd),
    lower.slice(bodyStart, bounds.bodyEnd)
  );
  const closeSlice =
    bounds.closeTag !== null ? text.slice(bounds.closeTag.start, bounds.closeTag.end) : '';

  return {
    rendered: `${text.slice(openStart, bodyStart)}${redactedBody}${closeSlice}`,
    nextCursor: bounds.blockEnd,
  };
}

/**
 * Redact `<about>` descriptions inside `<participant>` blocks whose `id` is
 * absent, unparseable, or not in `viewerPersonaIds`.
 *
 * Preserves the viewer's own `<participant id="...">` block, non-`<about>`
 * child elements (`<name>`, `<pronouns>`, `<timezone>`, `<guild_info>`), and
 * sibling `<character_participant>` blocks.
 */
export function redactOtherParticipantBiosInText(
  text: string,
  viewerPersonaIds: ReadonlySet<string>
): string {
  if (text.length === 0) {
    return text;
  }

  const lower = asciiLower(text);
  const scanInput: ParticipantScanInput = { text, lower, viewerPersonaIds };
  const out: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const openStart = findOpeningTag(lower, PARTICIPANT_TAG, cursor);
    if (openStart === -1) {
      return cursor === 0 ? text : `${out.join('')}${text.slice(cursor)}`;
    }

    const openTagEnd = text.indexOf('>', openStart + 1 + PARTICIPANT_TAG.length);
    if (openTagEnd === -1) {
      return cursor === 0 ? text : `${out.join('')}${text.slice(cursor)}`;
    }

    out.push(text.slice(cursor, openStart));
    const block = processParticipantBlock(scanInput, openStart, openTagEnd);
    out.push(block.rendered);
    cursor = block.nextCursor;
  }

  return out.join('');
}

/**
 * Return a copy of `payload` with other participants' `<about>` descriptions
 * redacted across every message in `payload.assembledPrompt.messages`.
 */
export function redactPayloadParticipantBios(
  payload: DiagnosticPayload,
  viewerPersonaIds: ReadonlySet<string>
): DiagnosticPayload {
  const assembled = payload.assembledPrompt as DiagnosticPayload['assembledPrompt'] | undefined;
  if (assembled === undefined || !Array.isArray(assembled.messages)) {
    return payload;
  }

  return {
    ...payload,
    assembledPrompt: {
      ...assembled,
      messages: assembled.messages.map(msg => ({
        ...msg,
        content:
          typeof msg.content === 'string'
            ? redactOtherParticipantBiosInText(msg.content, viewerPersonaIds)
            : msg.content,
      })),
    },
  };
}
