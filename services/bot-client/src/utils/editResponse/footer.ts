/**
 * Footer recovery for an edited reply.
 *
 * The stored reply text is undecorated; the footer the sender appended (model
 * line, mode badges) exists only on the live Discord message. An edit must
 * carry it forward, so it is read back off the live last chunk.
 */

import { BOT_FOOTER_PATTERNS } from '@tzurot/common-types/constants/discord';

/**
 * Whole-line matchers built from `BOT_FOOTER_PATTERNS`. The shared patterns are
 * global (`/g`), so calling `.test` on them directly mutates `lastIndex`; these
 * are fresh non-global copies, anchored so a line only counts when the entire
 * line is a footer. Matching runs against the line with trailing whitespace
 * removed, so a pasted footer line ending in a space or a carriage return
 * still counts.
 */
const FOOTER_LINE_MATCHERS: readonly RegExp[] = Object.values(BOT_FOOTER_PATTERNS).map(
  pattern => new RegExp(`^(?:${pattern.source})$`, pattern.flags.replace('g', ''))
);

function isFooterLine(line: string): boolean {
  const trimmed = line.trimEnd();
  return FOOTER_LINE_MATCHERS.some(matcher => matcher.test(trimmed));
}

/**
 * Prefix of the owner-only TTS notice lines the sender appends after the footer
 * (`buildOwnerOnlyTtsNoticeLines` in `services/responseFooter.ts`). The notice
 * text is free-form, so only the prefix identifies it. The sender does not
 * guarantee a footer line above a notice (a reply with no model line and no mode
 * badges emits notices alone), so a `-# ⚠️ ` line is footer only from the first
 * real footer line of its run onward (see `trailingFooterRunStart`).
 */
const TTS_NOTICE_PREFIX = '-# ⚠️ ';

function isTtsNoticeLine(line: string): boolean {
  return line.startsWith(TTS_NOTICE_PREFIX);
}

function isFooterOrTtsNoticeLine(line: string): boolean {
  return isFooterLine(line) || isTtsNoticeLine(line);
}

/**
 * Index of the first line of the trailing footer run that ends at `end` (exclusive).
 *
 * The run is the maximal block of footer or TTS-notice lines walking back from
 * `end`, then advanced to its first real footer line: `-# ⚠️ ` lines before that
 * line are reply text (model-written), not footer. A run with no real footer
 * line returns `end`, meaning there is no footer.
 */
function trailingFooterRunStart(lines: readonly string[], end: number): number {
  let start = end;
  while (start > 0 && isFooterOrTtsNoticeLine(lines[start - 1])) {
    start--;
  }
  for (let index = start; index < end; index++) {
    if (isFooterLine(lines[index])) {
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
 * Index into `FOOTER_LINE_MATCHERS` of the first matcher that accepts `line`;
 * `-1` when none does. Two footer lines of the same kind share an index.
 */
function footerKind(line: string): number {
  return FOOTER_LINE_MATCHERS.findIndex(matcher => matcher.test(line.trimEnd()));
}

/**
 * Keeps one line per footer kind: the content of a kind's last copy, at the
 * position of its first appearance. A whole block pasted twice collapses to
 * the block, and a partial re-paste (`A B` then a new `A`) yields `A B` with
 * the re-pasted line's content — the pasted-over kind wins its content while
 * the original layout keeps its order.
 *
 * Assumes a legitimate footer carries at most one line per footer kind (one
 * line per `BOT_FOOTER_PATTERNS` entry); a sender layout with two lines of one
 * kind would lose the earlier one.
 */
function keepLastCopyOfEachKind(lines: readonly string[]): string[] {
  const kinds = lines.map(footerKind);
  const lastCopyAt = new Map<number, number>();
  kinds.forEach((kind, index) => lastCopyAt.set(kind, index));
  const emittedKinds = new Set<number>();
  const kept: string[] = [];
  kinds.forEach((kind, index) => {
    if (emittedKinds.has(kind)) {
      return;
    }
    emittedKinds.add(kind);
    kept.push(lines[lastCopyAt.get(kind) ?? index]);
  });
  return kept;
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
 * pasted copy that was stored as reply text) collapses to one line per kind,
 * so each kind of footer line appears once.
 */
export function extractTrailingFooter(content: string): string {
  const lines = content.split('\n');
  const end = contentEnd(lines);
  const start = trailingFooterRunStart(lines, end);
  const block = lines
    .slice(start, end)
    .filter(line => !isTtsNoticeLine(line))
    .map(line => line.trimEnd());
  const kept = keepLastCopyOfEachKind(block);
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
 * skipped), counted as footer only from its first real footer line onward. So
 * `-# ⚠️ ` lines above the first real footer line are reply text and kept, and
 * a run with no real footer line at all is reply text entirely. The strip
 * repeats while the result keeps changing, so footer copies split by blank
 * lines all go.
 *
 * Only the blank lines between the reply and the footer are dropped. Whitespace
 * on the reply's last real line is kept, because text is stored as typed.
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
 * a footer run containing at least one real footer line. A run of only `-# ⚠️ `
 * notice lines does not count.
 */
export function endsInFooter(text: string): boolean {
  return stripTrailingFooter(text) !== text;
}
