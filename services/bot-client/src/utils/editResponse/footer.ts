/**
 * Footer recovery for an edited reply.
 *
 * The stored reply text is undecorated; the footer the sender appended (model
 * line, mode badges) exists only on the live Discord message. An edit must
 * carry it forward, so it is read back off the live last chunk.
 */

import { BOT_FOOTER_PATTERNS } from '@tzurot/common-types/constants/discord';
import { FOOTER_LABELS } from '@tzurot/common-types/constants/footerVocabulary';

type FooterKey = keyof typeof BOT_FOOTER_PATTERNS;

/**
 * Whole-line matchers built from `BOT_FOOTER_PATTERNS`, with their keys. The
 * shared patterns are global (`/g`), so calling `.test` on them directly
 * mutates `lastIndex`; these are fresh non-global copies, anchored so a line
 * only counts when the entire line is a footer. Matching runs against the line
 * with trailing whitespace removed, so a pasted footer line ending in a space
 * or a carriage return still counts.
 */
const FOOTER_KINDS: readonly { key: FooterKey; matcher: RegExp }[] = (
  Object.entries(BOT_FOOTER_PATTERNS) as [FooterKey, RegExp][]
).map(([key, pattern]) => ({
  key,
  matcher: new RegExp(`^(?:${pattern.source})$`, pattern.flags.replace('g', '')),
}));

/**
 * Position of each footer kind in the footer the sender emits
 * (`buildResponseFooter` in `services/responseFooter.ts`): the model line or,
 * when it is hidden, the mode line; then the one notice line (fallback or
 * failure); then mode-ended and preset-change notices; then the owner-only
 * collapsed voice notice. The record type makes a new `BOT_FOOTER_PATTERNS`
 * key fail to compile until it is ranked here.
 *
 * The collapsed voice notice is normally intercepted by the TTS-notice prefix
 * check before any kind lookup, so its rank is compile-completeness only.
 *
 * Kinds the sender no longer emits (the legacy line formats channel history
 * still holds, and the transcription attributions) rank after, in their old
 * sender order, so an edit of an old reply keeps its footer as it was.
 */
const SENDER_RANK: Record<FooterKey, number> = {
  MODEL: 0,
  MODE: 1,
  FALLBACK: 2,
  FAILED: 3,
  MODE_ENDED: 4,
  PRESET_NOTICE: 5,
  VOICE_NOTICES: 6,
  AUTO_RESPONSE: 7,
  PIGGYBACK_NOTE: 8,
  GUEST_MODE: 9,
  FRESH_MODE: 10,
  INCOGNITO_MODE: 11,
  LEGACY_FOCUS_MODE: 12,
  LEGACY_LATE_NOTICE: 13,
  TRANSCRIPT: 14,
  LEGACY_TRANSCRIPT: 15,
  TRANSCRIBED: 16,
};

function matchesFooter(matcher: RegExp, line: string): boolean {
  return matcher.test(line.trimEnd());
}

function isFooterLine(line: string): boolean {
  return FOOTER_KINDS.some(({ matcher }) => matchesFooter(matcher, line));
}

/**
 * Prefix of the current owner-only voice notice the sender appends after the
 * footer (`buildOwnerOnlyVoiceLine` in `services/responseFooter.ts`). The
 * notice text is free-form, so only the prefix identifies it.
 */
const VOICE_NOTICE_PREFIX = `-# ${FOOTER_LABELS.voice}: `;

/**
 * Prefixes of the owner-only TTS notice lines the sender appends after the
 * footer: the current `-# Voice: ` line and the older `-# ⚠️ ` line still in
 * history. The sender does not guarantee a footer line above a notice (a reply
 * with no model line and no mode tags emits the notice alone). A legacy `-# ⚠️ `
 * line is footer only from the first real footer line of its run onward; a
 * `-# Voice: ` line anchors a run on its own, like the collapsed count does
 * (see `trailingFooterRunStart`).
 */
const TTS_NOTICE_PREFIXES: readonly string[] = [VOICE_NOTICE_PREFIX, '-# ⚠️ '];

function isTtsNoticeLine(line: string): boolean {
  return TTS_NOTICE_PREFIXES.some(prefix => line.startsWith(prefix));
}

/**
 * Any current-format `-# Voice: ` line — a single free-form notice counts as a
 * footer line exactly like the collapsed `-# Voice: N notices · /inspect` one,
 * so both strip out of an edited reply instead of re-sending as reply text.
 */
function isVoiceNoticeLine(line: string): boolean {
  return line.startsWith(VOICE_NOTICE_PREFIX);
}

function isFooterOrTtsNoticeLine(line: string): boolean {
  return isFooterLine(line) || isTtsNoticeLine(line);
}

/**
 * Index of the first line of the trailing footer run that ends at `end` (exclusive).
 *
 * The run is the maximal block of footer or TTS-notice lines walking back from
 * `end`, then advanced to its first real footer line — any footer kind, or a
 * `-# Voice: ` notice line, which anchors the run on its own. Legacy `-# ⚠️ `
 * notice lines before that line are reply text (model-written), not footer. A
 * run with no real footer line returns `end`, meaning there is no footer.
 */
function trailingFooterRunStart(lines: readonly string[], end: number): number {
  let start = end;
  while (start > 0 && isFooterOrTtsNoticeLine(lines[start - 1])) {
    start--;
  }
  for (let index = start; index < end; index++) {
    if (isFooterLine(lines[index]) || isVoiceNoticeLine(lines[index])) {
      return index;
    }
  }
  return end;
}

/** Index just past the last non-blank line (0 when every line is blank). */
function contentEnd(lines: readonly string[]): number {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') {
    end--;
  }
  return end;
}

/**
 * Key in `BOT_FOOTER_PATTERNS` of the first kind that accepts `line`, or `null`
 * when none does.
 */
function footerKind(line: string): FooterKey | null {
  return FOOTER_KINDS.find(({ matcher }) => matchesFooter(matcher, line))?.key ?? null;
}

/**
 * Deduplicates footer lines and orders them by the sender's own order
 * (`SENDER_RANK`). For single-line kinds, keeps the last copy of each kind;
 * for `PRESET_NOTICE` (where a reply may carry up to three distinct notices),
 * deduplicates by exact line text so distinct notes survive while pasted
 * duplicates collapse.
 *
 * The sender's block is always the suffix of the live run, in rank order, so
 * ranking restores it when an earlier partial paste precedes it: a pasted `F`
 * followed by the sender's `M F` yields `M F`. A whole block pasted twice
 * collapses to the block, and a partial re-paste (`A B` then a new `A`) yields
 * `A B` with the re-pasted line's content.
 */
function dedupeFooterKinds(entries: readonly (readonly [FooterKey, string])[]): string[] {
  const deduped = new Map<string, readonly [FooterKey, string]>();
  for (const entry of entries) {
    const [kind, line] = entry;
    const key = kind === 'PRESET_NOTICE' ? `${kind}\0${line}` : kind;
    deduped.set(key, entry);
  }
  return [...deduped.values()]
    .sort(([kindA], [kindB]) => SENDER_RANK[kindA] - SENDER_RANK[kindB])
    .map(([, line]) => line);
}

/**
 * The trailing block of footer lines of a live message, including the leading
 * newline the sender puts before it; `''` when the message ends in no footer.
 *
 * Trailing blank lines on the live content do not hide the footer, and emitted
 * lines carry no trailing whitespace, so a pasted line ending in a space or a
 * carriage return comes back clean.
 *
 * A footer-only message (the sender emits one when the footer overflowed the
 * last chunk) yields the whole message with a leading newline added, so the
 * result can be re-appended to any text the same way.
 *
 * TTS notice lines are dropped from the result: they describe the audio of the
 * original send, and an edit removes that audio. A repeated footer block (a
 * pasted copy that was stored as reply text) collapses duplicates — one line
 * per single-line kind, and one copy per distinct preset-change notice.
 */
export function extractTrailingFooter(content: string): string {
  const lines = content.split('\n');
  const end = contentEnd(lines);
  const start = trailingFooterRunStart(lines, end);
  const entries: [FooterKey, string][] = [];
  for (const rawLine of lines.slice(start, end)) {
    // Check TTS notice before footerKind: PIGGYBACK_NOTE can overlap `-# ⚠️ `.
    if (isTtsNoticeLine(rawLine)) {
      continue;
    }
    const line = rawLine.trimEnd();
    const kind = footerKind(line);
    if (kind !== null) {
      entries.push([kind, line]);
    }
  }
  const kept = dedupeFooterKinds(entries);
  return kept.length === 0 ? '' : `\n${kept.join('\n')}`;
}

/** One strip pass: removes the single trailing footer run, if any. */
function stripTrailingFooterRun(text: string): string {
  const lines = text.split('\n');
  const end = contentEnd(lines);
  const start = trailingFooterRunStart(lines, end);
  if (start === end) {
    return text;
  }
  let keep = start;
  while (keep > 0 && lines[keep - 1].trim() === '') {
    keep--;
  }
  // A CRLF separator at the cut leaves its `\r` on the kept last line; drop it.
  const kept = lines.slice(0, keep).join('\n');
  return kept.endsWith('\r') ? kept.slice(0, -1) : kept;
}

/**
 * Removes the footer blocks a sender appended, so a footer pasted into the
 * Edit Response modal is not stored as reply text (the save re-appends the
 * footer from the live message). Text with no trailing footer run is returned
 * as-is.
 *
 * Each run is the trailing footer and TTS-notice lines (trailing blank lines
 * skipped), counted as footer from its first real footer line onward — any
 * footer kind, or a `-# Voice: ` notice line, which anchors the run on its
 * own. So legacy `-# ⚠️ ` notice lines above the first real footer line are
 * reply text and kept, and a run with only `-# ⚠️ ` lines is reply text
 * entirely. The strip repeats while the result keeps changing, so footer
 * copies split by blank lines all go.
 *
 * Only the blank lines between the reply and the footer are dropped. Whitespace
 * on the reply's last real line is kept, because text is stored as typed; the
 * one exception is a CRLF separator's `\r` at the cut, which is dropped.
 *
 * Known limit: a `-# ⚠️ `-only block separated by blank lines — whether at the
 * end or between footer copies (`Reply\n<model>\n\n-# ⚠️ notice` or
 * `Reply\n<model>\n\n-# ⚠️ notice\n\n<model>`) — stops the strip at that block,
 * because a run with no real footer line is reply text. The deliberate
 * asymmetry: a model-written `-# Voice: …` line does NOT share this limit — it
 * anchors a footer run on its own (like the collapsed count), so a reply that
 * legitimately ends with one loses it on the edit.
 */
export function stripTrailingFooter(text: string): string {
  let current = text;
  let next = stripTrailingFooterRun(current);
  while (next !== current) {
    current = next;
    next = stripTrailingFooterRun(current);
  }
  return current;
}

/**
 * True when `stripTrailingFooter` would change the text, i.e. the text ends in
 * a footer run containing at least one real footer line (a `-# Voice: ` notice
 * line counts). A run of only legacy `-# ⚠️ ` notice lines does not count.
 */
export function endsInFooter(text: string): boolean {
  return stripTrailingFooter(text) !== text;
}
