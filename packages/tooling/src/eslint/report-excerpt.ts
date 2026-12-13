/**
 * Shared one-line excerpt for ratchet-rule report messages.
 *
 * Collapses whitespace runs (newlines included) to single spaces, then cuts the
 * result to `max` characters, ending in '…' when it had to be shortened.
 */

/** Default excerpt length, in characters, including the trailing ellipsis. */
export const REPORT_EXCERPT_MAX = 40;

export function reportExcerpt(text: string, max: number = REPORT_EXCERPT_MAX): string {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
