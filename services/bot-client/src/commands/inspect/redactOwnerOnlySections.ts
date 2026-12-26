/**
 * Hides owner-only prompt sections from `/inspect` diagnostic payloads, for
 * viewers who cannot see the character card.
 *
 * Which sections are owner-only is declared in
 * `@tzurot/common-types/constants/promptSections`. Each such block keeps its
 * tags and loses its body; a block with no closing tag is hidden to the end of
 * the message. A stored log can hold sections the table does not list, so in a
 * non-system message that opens with the volatile prefix, each top-level block
 * that is not a listed `viewer` section is hidden the same way. Like the
 * participant-bio redaction, only `assembledPrompt.messages` is scanned, using
 * the same linear tag scanners.
 */

import {
  OWNER_ONLY_SECTION_TAGS,
  VIEWER_TURN_WRAPPER_TAGS,
  VOLATILE_SECTION_AUDIENCE,
  type VolatileSectionId,
} from '@tzurot/common-types/constants/promptSections';
import type { DiagnosticPayload } from '@tzurot/common-types/types/diagnostic';
import { asciiLower, findClosingTag, findOpeningTag } from './redactParticipantBios.js';

/** Sentinel text replacing redacted owner-only section bodies. */
export const REDACTED_OWNER_ONLY_SECTION = '[REDACTED — hidden for non-owner]';

/** Replace the body of every `<tagName ...>...</tagName>` block in `text`. */
function redactTagBodies(text: string, tagName: string): string {
  const lower = asciiLower(text);
  const out: string[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const openStart = findOpeningTag(lower, tagName, cursor);
    if (openStart === -1) {
      break;
    }

    const openTagEnd = text.indexOf('>', openStart + 1 + tagName.length);
    if (openTagEnd === -1) {
      out.push(text.slice(cursor, openStart), REDACTED_OWNER_ONLY_SECTION);
      return out.join('');
    }

    out.push(text.slice(cursor, openTagEnd + 1), REDACTED_OWNER_ONLY_SECTION);

    const closeTag = findClosingTag(lower, tagName, openTagEnd + 1);
    if (closeTag === null) {
      return out.join('');
    }

    out.push(text.slice(closeTag.start, closeTag.end));
    cursor = closeTag.end;
  }

  out.push(text.slice(cursor));
  return out.join('');
}

/** How the volatile prefix always opens. */
const VOLATILE_PREFIX_START = '<context>';
/** Sticky: optional whitespace at `lastIndex`. */
const WHITESPACE = /\s*/y;
/** Sticky: an opening tag at `lastIndex`, capturing its name. */
const OPENING_TAG_NAME = /<([a-z_][a-z0-9_.-]*)(?=[\s/>])/y;

function isViewerSection(name: string): boolean {
  return (
    Object.hasOwn(VOLATILE_SECTION_AUDIENCE, name) &&
    VOLATILE_SECTION_AUDIENCE[name as VolatileSectionId] === 'viewer'
  );
}

/**
 * Read the top-level block that starts at or after `from`, past any whitespace.
 * Returns the tag name and where its `<` sits, or `null` at the speaker's turn:
 * plain text, or one of the turn wrappers.
 */
function readPrefixBlock(lower: string, from: number): { name: string; start: number } | null {
  WHITESPACE.lastIndex = from;
  WHITESPACE.exec(lower);
  const start = WHITESPACE.lastIndex;

  OPENING_TAG_NAME.lastIndex = start;
  const name = OPENING_TAG_NAME.exec(lower)?.[1];
  if (name === undefined || VIEWER_TURN_WRAPPER_TAGS.some(tag => tag === name)) {
    return null;
  }
  return { name, start };
}

/**
 * Walk the top-level blocks of a volatile prefix and hide every one that is not
 * a `viewer` section. The walk ends at the speaker's turn.
 */
function redactUnlistedPrefixBlocks(text: string): string {
  if (!text.startsWith(VOLATILE_PREFIX_START)) {
    return text;
  }
  const lower = asciiLower(text);
  const out: string[] = [];
  let copied = 0;
  let block = readPrefixBlock(lower, 0);

  while (block !== null) {
    const openTagEnd = lower.indexOf('>', block.start);
    const closeTag = openTagEnd === -1 ? null : findClosingTag(lower, block.name, openTagEnd + 1);

    if (!isViewerSection(block.name)) {
      const bodyStart = openTagEnd === -1 ? block.start : openTagEnd + 1;
      out.push(text.slice(copied, bodyStart), REDACTED_OWNER_ONLY_SECTION);
      copied = closeTag === null ? text.length : closeTag.start;
    }
    block = closeTag === null ? null : readPrefixBlock(lower, closeTag.end);
  }

  out.push(text.slice(copied));
  return out.join('');
}

function redactMessageText(role: string, text: string): string {
  const walked = role === 'system' ? text : redactUnlistedPrefixBlocks(text);
  return OWNER_ONLY_SECTION_TAGS.reduce(redactTagBodies, walked);
}

/**
 * Return a copy of `payload` with owner-only sections redacted across every
 * message in `payload.assembledPrompt.messages`, whatever its role.
 */
export function redactPayloadOwnerOnlySections(payload: DiagnosticPayload): DiagnosticPayload {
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
          typeof msg.content === 'string' ? redactMessageText(msg.role, msg.content) : msg.content,
      })),
    },
  };
}
