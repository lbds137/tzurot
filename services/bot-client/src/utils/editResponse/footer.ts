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
 * line is a footer.
 */
const FOOTER_LINE_MATCHERS: readonly RegExp[] = Object.values(BOT_FOOTER_PATTERNS).map(
  pattern => new RegExp(`^(?:${pattern.source})$`, pattern.flags.replace('g', ''))
);

function isFooterLine(line: string): boolean {
  return FOOTER_LINE_MATCHERS.some(matcher => matcher.test(line));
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

/** Index just past the last non-blank line; `lines.length` when none is blank. */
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
  return FOOTER_LINE_MATCHERS.findIndex(matcher => matcher.test(line));
}

/**
 * Keeps a line only when no later line has the same kind, so a block that was
 * pasted twice collapses to its last copy. Only whole-block repeats keep their
 * order: a partial re-paste (`A B` then `A`) yields `B A`.
 *
 * Assumes a legitimate footer carries at most one line per footer kind (one
 * line per `BOT_FOOTER_PATTERNS` entry); a sender layout with two lines of one
 * kind would lose the earlier one.
 */
function keepLastCopyOfEachKind(lines: readonly string[]): string[] {
  const kinds = lines.map(footerKind);
  return lines.filter((_, index) => kinds.lastIndexOf(kinds[index]) === index);
}

/**
 * The trailing block of footer lines of a live message, including the leading
 * newline the sender puts before it; `''` when the message ends in no footer.
 *
 * A footer-only message (the sender emits one when the footer overflowed the
 * last chunk) yields the whole message with a leading newline added, so the
 * result can be re-appended to any text the same way.
 *
 * TTS notice lines are dropped from the result: they describe the audio of the
 * original send, and an edit removes that audio. A repeated footer block (a
 * pasted copy that was stored as reply text) collapses to its last copy, so each
 * kind of footer line appears once.
 */
export function extractTrailingFooter(content: string): string {
  const lines = content.split('\n');
  const start = trailingFooterRunStart(lines, lines.length);
  const kept = keepLastCopyOfEachKind(lines.slice(start).filter(line => !isTtsNoticeLine(line)));
  return kept.length === 0 ? '' : `\n${kept.join('\n')}`;
}

/**
 * Removes the footer block a sender appended, so a footer pasted into the Edit
 * Response modal is not stored as reply text (the save re-appends the footer
 * from the live message). Text with no trailing footer run is returned as-is.
 *
 * The run is the trailing footer and TTS-notice lines (trailing blank lines
 * skipped), counted as footer only from its first real footer line onward. So
 * `-# ⚠️ ` lines above the first real footer line are reply text and kept, and
 * a run with no real footer line at all is reply text entirely.
 *
 * Only the blank lines between the reply and the footer are dropped. Whitespace
 * on the reply's last real line is kept, because text is stored as typed.
 */
export function stripTrailingFooter(text: string): string {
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
  return lines.slice(0, keep).join('\n');
}
