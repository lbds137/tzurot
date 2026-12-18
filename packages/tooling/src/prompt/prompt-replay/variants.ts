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
    for (const match of message.content.matchAll(TAG_NAME_IN_CONTENT_RE)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

/** `replace-in-section`: replace EVERY occurrence of `find` inside the
 * section's span only — the rest of the system message stays byte-identical.
 * The offset-aware core: `offset` is the DELTA-TRANSLATED span start (a prior
 * length-changing edit shifts it); returns the new span length — the caller's
 * delta contribution. */
function applyReplaceInSectionAt(
  messages: ReplayMessage[],
  sections: ReplaySection[] | undefined,
  edit: Extract<VariantEdit, { kind: 'replace-in-section' }>,
  offset: number,
  chars: number
): number {
  const sys = messages[systemMessageIndex(messages)];
  const span = sys.content.slice(offset, offset + chars);
  if (!span.includes(edit.find)) {
    throw new VariantApplyError('replace-in-section', {
      missingTarget: `find substring "${edit.find}" not present in section "${edit.section}"`,
      available: `section ids: ${sections?.map(s => s.id).join(', ')}`,
    });
  }
  const replaced = span.split(edit.find).join(edit.replacement);
  sys.content = sys.content.slice(0, offset) + replaced + sys.content.slice(offset + chars);
  return replaced.length;
}

/** `replace-section`: rewrite the whole section span with `text`; returns the
 * new span length. */
function applyReplaceSectionAt(
  messages: ReplayMessage[],
  edit: Extract<VariantEdit, { kind: 'replace-section' }>,
  offset: number,
  chars: number
): number {
  const sys = messages[systemMessageIndex(messages)];
  sys.content = sys.content.slice(0, offset) + edit.text + sys.content.slice(offset + chars);
  return edit.text.length;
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

/** The tag-name shape `remove-block` accepts — the failure-message string AND
 * the single source of both regexes below (the guard's anchored form and
 * `collectTagNames`' in-content scan): the tag is interpolated into a match
 * RegExp, so no metacharacter may reach it. */
const TAG_NAME_SHAPE = '[a-z][a-z0-9_-]*';
const TAG_NAME_RE = new RegExp(`^(?:${TAG_NAME_SHAPE})$`);
const TAG_NAME_IN_CONTENT_RE = new RegExp(`<(${TAG_NAME_SHAPE})`, 'g');

/** The edit kind applyRemoveBlock handles — single-sourced so the Extract type, both failure throws and the apply switch share one literal. */
const REMOVE_BLOCK_KIND = 'remove-block' as const;

export function applyRemoveBlock(
  messages: ReplayMessage[],
  edit: Extract<VariantEdit, { kind: typeof REMOVE_BLOCK_KIND }>
): void {
  if (!TAG_NAME_RE.test(edit.tag)) {
    throw new VariantApplyError(REMOVE_BLOCK_KIND, {
      missingTarget:
        `tag "${edit.tag}" is not a valid tag name — it must match ` +
        `${TAG_NAME_SHAPE} (it is built into a match RegExp, so "/" "." "$" and friends are rejected)`,
      available: `tags present: ${collectTagNames(messages).join(', ') || '(none)'}`,
    });
  }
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
    throw new VariantApplyError(REMOVE_BLOCK_KIND, {
      missingTarget: `no <${edit.tag}>...</${edit.tag}> block in any message`,
      available: `tags present: ${collectTagNames(messages).join(', ') || '(none)'}`,
    });
  }
}

/** The section-span edits, whose stored offsets are absolute in the ORIGINAL
 * system message. */
type SectionEdit = Extract<VariantEdit, { kind: 'replace-in-section' | 'replace-section' }>;

/** Apply the collected section edits in ascending stored-offset order (the
 * stable sort keeps same-section edits in file order). `delta` carries ONLY
 * the shifts from sections that come BEFORE the current one; a section's own
 * edits must not shift its own offset. `liveChars` tracks the current
 * section's length (its original `chars` plus its own accumulated change), so
 * a second edit on an already-shrunk section slices the section's live span,
 * not a stale original-length one. */
function applySectionEdits(
  messages: ReplayMessage[],
  sections: ReplaySection[] | undefined,
  sectionEdits: { edit: SectionEdit; offset: number; chars: number }[]
): void {
  sectionEdits.sort((a, b) => a.offset - b.offset);
  let delta = 0;
  let currentOffset: number | null = null;
  let currentOrigChars = 0;
  let liveChars = 0;
  for (const { edit, offset, chars } of sectionEdits) {
    if (offset !== currentOffset) {
      if (currentOffset !== null) {
        delta += liveChars - currentOrigChars;
      }
      currentOffset = offset;
      currentOrigChars = chars;
      liveChars = chars;
    }
    const effectiveOffset = offset + delta;
    const newSpanLength =
      edit.kind === 'replace-section'
        ? applyReplaceSectionAt(messages, edit, effectiveOffset, liveChars)
        : applyReplaceInSectionAt(messages, sections, edit, effectiveOffset, liveChars);
    liveChars = newSpanLength;
  }
}

/** Apply one variant to a turn, returning the mutated DEEP CLONE. Throws
 * VariantApplyError with the missing target + available alternatives.
 *
 * Section edits apply FIRST, in ascending stored-offset order with a running
 * delta: the stored offsets are absolute in the ORIGINAL system message, so a
 * length-changing edit must translate every later section's offset before it
 * is used — otherwise a later edit silently hits the wrong span. The remaining
 * edits (append/remove — content-matched, not offset-addressed) follow in file
 * order. */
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
  const sectionEdits: { edit: SectionEdit; offset: number; chars: number }[] = [];
  const otherEdits: VariantEdit[] = [];
  for (const edit of variant.edits) {
    if (edit.kind === 'replace-in-section' || edit.kind === 'replace-section') {
      const section = resolveSection(requireSections(sections), edit.section);
      sectionEdits.push({ edit, offset: section.offset, chars: section.chars });
    } else {
      otherEdits.push(edit);
    }
  }
  applySectionEdits(messages, sections, sectionEdits);
  for (const edit of otherEdits) {
    switch (edit.kind) {
      case 'append-system':
        applyAppendSystem(messages, edit);
        break;
      case 'append-after-history':
        applyAppendAfterHistory(messages, edit);
        break;
      case REMOVE_BLOCK_KIND:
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

/** The `--label` charset shape (runner.ts's `runDirFor` enforces it on
 * --label). Arm file names derive from variant names, so the same shape
 * guards them — it rejects `/`, whitespace and, with the `..` check below,
 * traversal-ish names. */
export const NAME_SAFE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A variant name must survive its trip into an arm file name. */
export function assertValidVariantName(name: string): void {
  if (!NAME_SAFE_PATTERN.test(name) || name.includes('..')) {
    throw new UsageError(
      `variant name "${name}" must match [A-Za-z0-9][A-Za-z0-9._-]* with no ".." — ` +
        'arm file names derive from it, so "/", ".." and whitespace are rejected.'
    );
  }
}

/** Every variant name valid AND distinct — duplicate names would collide on
 * one arm file and double-judge the same arm. */
export function assertValidVariantNames(variants: Variant[]): void {
  const seen = new Set<string>();
  for (const variant of variants) {
    assertValidVariantName(variant.name);
    if (seen.has(variant.name)) {
      throw new UsageError(
        `duplicate variant name "${variant.name}" — two variants with one name would ` +
          'write the same arm file and judge the same arm twice. Rename one.'
      );
    }
    seen.add(variant.name);
  }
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
  assertValidVariantNames(variants);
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
