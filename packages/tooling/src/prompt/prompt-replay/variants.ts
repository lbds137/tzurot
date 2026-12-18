/**
 * Variant application for `prompt:replay run`.
 *
 * A variants file carries named edit lists applied to a DEEP CLONE of each
 * saved turn's assembled messages — the sample on disk is never mutated.
 * Every edit targets a named thing (a section id, a find substring, a tag
 * name); a target that does not exist in that turn FAILS LOUDLY with the
 * available alternatives listed, both in the pre-flight pass (before any
 * model spend) and at application time.
 *
 * Section edits rely on `assembledPrompt.systemPromptSections`:
 * `{id, tier, offset, chars}` where `offset` indexes into the SYSTEM
 * message's content and the sections tile that message with `'\n\n'`
 * separators (writer: ai-worker's `layoutSections`; verified on a real dev
 * row). The section ids mirror ai-worker's `SectionDescription`.
 */

import { UsageError } from '../../utils/errors.js';
import type { ReplayMessage, ReplaySection, SavedTurn, Variant, VariantEdit } from './types.js';

/** Separator between rendered sections (ai-worker's SECTION_SEPARATOR). */
const SECTION_SEPARATOR = '\n\n';

export interface VariantApplyFailure {
  missingTarget: string;
  available: string;
}

/** Loud, target-specific failure for a variant edit whose target is absent. */
export class VariantApplyError extends Error {
  readonly failure: VariantApplyFailure;

  constructor(kind: string, failure: VariantApplyFailure) {
    super(`${kind}: ${failure.missingTarget} (${failure.available})`);
    this.name = 'VariantApplyError';
    this.failure = failure;
  }
}

function systemMessageIndex(messages: ReplayMessage[]): number {
  const idx = messages.findIndex(m => m.role === 'system');
  if (idx < 0) {
    throw new VariantApplyError('system edit', {
      missingTarget: 'no system-role message in the turn',
      available: `roles: ${messages.map(m => m.role).join(',')}`,
    });
  }
  return idx;
}

function requireSections(sections: ReplaySection[] | undefined): ReplaySection[] {
  if (sections === undefined || sections.length === 0) {
    throw new VariantApplyError('section edit', {
      missingTarget: 'the turn has no systemPromptSections in its saved payload',
      available: 'section edits need logs written after the section model shipped',
    });
  }
  return sections;
}

function resolveSection(sections: ReplaySection[], id: string): ReplaySection {
  const section = sections.find(s => s.id === id);
  if (section === undefined) {
    throw new VariantApplyError('section edit', {
      missingTarget: `section id "${id}"`,
      available: `available section ids: ${sections.map(s => s.id).join(', ')}`,
    });
  }
  return section;
}

/** Distinct opening-tag names found across the messages (for loud failures). */
export function collectTagNames(messages: ReplayMessage[]): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    for (const match of message.content.matchAll(/<([a-z][a-z0-9_-]*)/g)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

/** `replace-in-section`: replace EVERY occurrence of `find` inside the
 * section's span only — the rest of the system message stays byte-identical. */
export function applyReplaceInSection(
  messages: ReplayMessage[],
  sections: ReplaySection[] | undefined,
  edit: Extract<VariantEdit, { kind: 'replace-in-section' }>
): void {
  const sys = messages[systemMessageIndex(messages)];
  const section = resolveSection(requireSections(sections), edit.section);
  const span = sys.content.slice(section.offset, section.offset + section.chars);
  if (!span.includes(edit.find)) {
    throw new VariantApplyError('replace-in-section', {
      missingTarget: `find substring "${edit.find}" not present in section "${edit.section}"`,
      available: `section ids: ${sections?.map(s => s.id).join(', ')}`,
    });
  }
  const replaced = span.split(edit.find).join(edit.replacement);
  sys.content =
    sys.content.slice(0, section.offset) +
    replaced +
    sys.content.slice(section.offset + section.chars);
}

/** `replace-section`: rewrite the whole section span with `text`. */
export function applyReplaceSection(
  messages: ReplayMessage[],
  sections: ReplaySection[] | undefined,
  edit: Extract<VariantEdit, { kind: 'replace-section' }>
): void {
  const sys = messages[systemMessageIndex(messages)];
  const section = resolveSection(requireSections(sections), edit.section);
  sys.content =
    sys.content.slice(0, section.offset) +
    edit.text +
    sys.content.slice(section.offset + section.chars);
}

/** `append-system`: append a block to the system message's content, separated
 * by the section separator (the voice_note prototype's shape). */
export function applyAppendSystem(
  messages: ReplayMessage[],
  edit: Extract<VariantEdit, { kind: 'append-system' }>
): void {
  const sys = messages[systemMessageIndex(messages)];
  sys.content = `${sys.content}${SECTION_SEPARATOR}${edit.text}`;
}

/** `append-after-history`: append a block after the conversation history.
 *
 * The logged shape embeds everything non-system in user-role messages — the
 * pipeline's own per-turn additions (volatile prefix, references) ride inside
 * the LAST user message, and no trailing system-role message exists anywhere
 * in the logged shape. So this kind appends to the LAST message's content
 * (that same container), separated by a blank line, rather than minting a
 * message shape the logged turns never use. */
export function applyAppendAfterHistory(
  messages: ReplayMessage[],
  edit: Extract<VariantEdit, { kind: 'append-after-history' }>
): void {
  const last = messages.at(-1);
  if (last === undefined || messages.length === 1) {
    throw new VariantApplyError('append-after-history', {
      missingTarget: 'no non-system message to append after',
      available: `roles: ${messages.map(m => m.role).join(',')}`,
    });
  }
  last.content = `${last.content}\n\n${edit.text}`;
}

/** `remove-block`: delete every `<tag ...>...</tag>` span across all messages. */
export function applyRemoveBlock(
  messages: ReplayMessage[],
  edit: Extract<VariantEdit, { kind: 'remove-block' }>
): void {
  const re = new RegExp(`<${edit.tag}(\\s[^>]*)?>[\\s\\S]*?<\\/${edit.tag}>`, 'g');
  let removed = 0;
  for (const message of messages) {
    const next = message.content.replace(re, () => {
      removed += 1;
      return '';
    });
    message.content = next;
  }
  if (removed === 0) {
    throw new VariantApplyError('remove-block', {
      missingTarget: `no <${edit.tag}>...</${edit.tag}> block in any message`,
      available: `tags present: ${collectTagNames(messages).join(', ') || '(none)'}`,
    });
  }
}

/** Apply one variant to a turn, returning the mutated DEEP CLONE. Throws
 * VariantApplyError with the missing target + available alternatives. */
export function applyVariantToTurn(turn: SavedTurn, variant: Variant): ReplayMessage[] {
  const assembled = turn.data.assembledPrompt;
  if (assembled?.messages === undefined || assembled.messages.length === 0) {
    throw new VariantApplyError('variant application', {
      missingTarget: `turn ${turn.requestId} has no assembledPrompt.messages`,
      available: 'the sample only replays turns with a saved assembled prompt',
    });
  }
  const messages: ReplayMessage[] = structuredClone(assembled.messages);
  const sections = assembled.systemPromptSections;
  for (const edit of variant.edits) {
    switch (edit.kind) {
      case 'replace-in-section':
        applyReplaceInSection(messages, sections, edit);
        break;
      case 'replace-section':
        applyReplaceSection(messages, sections, edit);
        break;
      case 'append-system':
        applyAppendSystem(messages, edit);
        break;
      case 'append-after-history':
        applyAppendAfterHistory(messages, edit);
        break;
      case 'remove-block':
        applyRemoveBlock(messages, edit);
        break;
    }
  }
  return messages;
}

export interface PreflightIssue {
  turnIdx: number;
  turnId: string;
  variantName: string;
  message: string;
}

/** Reserved variant name: arm `variant:base-floor` would produce judgment keys
 * ending `:base-floor`, colliding with the judge's own base-floor row suffix
 * (see judge.ts) and contaminating the main verdict summary. */
export const RESERVED_VARIANT_NAME = 'base-floor';

function issueMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Pre-flight: validate every (turn × variant) edit target BEFORE any spend.
 * Applies each variant to a throwaway clone per turn and collects every
 * failure — the caller prints them all and exits without replaying. */
export function preflightVariants(turns: SavedTurn[], variants: Variant[]): PreflightIssue[] {
  const reserved = variants.find(v => v.name === RESERVED_VARIANT_NAME);
  if (reserved !== undefined) {
    throw new UsageError(
      `variant name "${RESERVED_VARIANT_NAME}" is reserved — it would collide with the ` +
        'judge\'s ":base-floor" base-floor row suffix and corrupt the verdict summary. Rename the variant.'
    );
  }
  const issues: PreflightIssue[] = [];
  for (const [turnIdx, turn] of turns.entries()) {
    for (const variant of variants) {
      try {
        applyVariantToTurn(turn, variant);
      } catch (error) {
        issues.push({
          turnIdx,
          turnId: turn.requestId,
          variantName: variant.name,
          message: issueMessage(error),
        });
      }
    }
  }
  return issues;
}

/** Base messages for a turn: the logged payload, deep-cloned, unedited. */
export function baseMessagesForTurn(turn: SavedTurn): ReplayMessage[] {
  const messages = turn.data.assembledPrompt?.messages;
  if (messages === undefined || messages.length === 0) {
    throw new VariantApplyError('replay', {
      missingTarget: `turn ${turn.requestId} has no assembledPrompt.messages`,
      available: 'the sample only replays turns with a saved assembled prompt',
    });
  }
  return structuredClone(messages);
}
