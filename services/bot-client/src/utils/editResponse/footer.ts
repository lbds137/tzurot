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
 * Prefix of the owner-only TTS notice lines the sender appends last
 * (`DiscordResponseSender.buildOwnerOnlyTtsNoticeLines`). The notice text is
 * free-form, so only the prefix identifies it.
 */
const TTS_NOTICE_PREFIX = '-# ⚠️ ';

function isTtsNoticeLine(line: string): boolean {
  return line.startsWith(TTS_NOTICE_PREFIX);
}

function isFooterOrTtsNoticeLine(line: string): boolean {
  return isFooterLine(line) || isTtsNoticeLine(line);
}

/**
 * Index of the first line of the run of lines accepted by `belongs` that ends
 * `lines`; `lines.length` when the last line is not accepted.
 */
function trailingFooterRunStart(
  lines: readonly string[],
  belongs: (line: string) => boolean
): number {
  let start = lines.length;
  while (start > 0 && belongs(lines[start - 1])) {
    start--;
  }
  return start;
}

/**
 * Removes the trailing run of lines accepted by `belongs`, after skipping
 * trailing blank lines and dropping the blank lines between the reply and the
 * run. Text with no such run is returned as-is.
 */
function stripTrailingRun(text: string, belongs: (line: string) => boolean): string {
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') {
    end--;
  }
  const start = trailingFooterRunStart(lines.slice(0, end), belongs);
  if (start === end) {
    return text;
  }
  let keep = start;
  while (keep > 0 && lines[keep - 1].trim() === '') {
    keep--;
  }
  return lines.slice(0, keep).join('\n');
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
 * pasted twice collapses to its last copy while order is preserved.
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
 * TTS notice lines are walked past but dropped from the result: they describe
 * the audio of the original send, and an edit removes that audio. A repeated
 * footer block (a pasted copy that was stored as reply text) collapses to its
 * last copy, so each kind of footer line appears once.
 */
export function extractTrailingFooter(content: string): string {
  const lines = content.split('\n');
  const start = trailingFooterRunStart(lines, isFooterOrTtsNoticeLine);
  const kept = keepLastCopyOfEachKind(lines.slice(start).filter(line => !isTtsNoticeLine(line)));
  return kept.length === 0 ? '' : `\n${kept.join('\n')}`;
}

/**
 * Removes the footer block a sender appended, so a footer pasted into the Edit
 * Response modal is not stored as reply text (the save re-appends the footer
 * from the live message). Text with no trailing footer run is returned as-is.
 *
 * Only the blank lines between the reply and the footer are dropped. Whitespace
 * on the reply's last real line is kept, because text is stored as typed.
 */
export function stripTrailingFooter(text: string): string {
  return stripTrailingRun(text, isFooterOrTtsNoticeLine);
}

/**
 * Removes only the trailing run of real footer lines (the `BOT_FOOTER_PATTERNS`
 * shapes), keeping a trailing `-# ⚠️ ` TTS notice line. Used when the reply
 * itself may end in model-written `-# ⚠️ ` lines: those are reply text and must
 * survive, while footer lines pasted after them are still dropped. Blank-line
 * handling matches `stripTrailingFooter`; text with no such run is returned
 * unchanged.
 */
export function stripTrailingBotFooterLines(text: string): string {
  return stripTrailingRun(text, isFooterLine);
}

/**
 * True when the trailing footer run `stripTrailingFooter` would remove (trailing
 * blank lines skipped) contains at least one `-# ⚠️ ` TTS notice line. Such a
 * line can be model-written reply text, so stripping that run is ambiguous.
 */
export function endsInTtsNoticeShapedRun(text: string): boolean {
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') {
    end--;
  }
  const start = trailingFooterRunStart(lines.slice(0, end), isFooterOrTtsNoticeLine);
  return lines.slice(start, end).some(isTtsNoticeLine);
}
