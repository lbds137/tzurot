/**
 * Link scanning and angle-bracket wrapping for character replies.
 *
 * A link the character was not given is sent in angle brackets, so Discord
 * shows no preview. All four public helpers share `scanReplyLinkTokens`.
 */

import {
  OVERLONG_LINK_LENGTH,
  scanReplyLinkTokens,
  type ReplyLinkToken,
} from './replyLinkTokenizer.js';

export { OVERLONG_LINK_LENGTH };

const MAX_GIVEN_SUFFIX_LENGTH = 4;
const MAX_BRACKET_PASSES = 10;
const SCHEME_GLOBAL_RE = /https?:\/\//gi;

/** Remove all `http://` and `https://` schemes from an overlong link so it stays plain text. */
function stripSchemes(url: string): string {
  return url.replace(SCHEME_GLOBAL_RE, '');
}

/** Format a single scanned link token, returning whether the output changed from the input. */
function emitLinkToken(
  token: Extract<ReplyLinkToken, { kind: 'link' }>,
  given: ReadonlySet<string>,
  endsWithUnescapedBackslash: boolean,
  parts: string[]
): boolean {
  if (token.url.length > OVERLONG_LINK_LENGTH) {
    parts.push(stripSchemes(token.url), token.suffix);
    return true;
  }
  const isGiven =
    given.has(token.url) &&
    token.suffix.length <= MAX_GIVEN_SUFFIX_LENGTH &&
    (!token.isMaskedTarget || token.maskedFollowerOk);
  if (isGiven) {
    parts.push(token.url, token.suffix);
    return false;
  }
  if (endsWithUnescapedBackslash) {
    parts.push('\\');
  }
  parts.push('<', token.url, '>', token.suffix);
  return true;
}

/** Single pass of `bracketUngivenLinks`. */
function bracketPass(text: string, given: ReadonlySet<string>): string {
  const parts: string[] = [];
  let changed = false;
  let endsWithUnescapedBackslash = false;

  scanReplyLinkTokens(text, text.length, false, token => {
    if (token.kind === 'autolink') {
      if (token.url.length > OVERLONG_LINK_LENGTH) {
        parts.push(stripSchemes(token.url));
        changed = true;
      } else {
        parts.push(token.raw);
      }
      endsWithUnescapedBackslash = false;
      return;
    }

    if (token.kind === 'link') {
      if (emitLinkToken(token, given, endsWithUnescapedBackslash, parts)) {
        changed = true;
      }
      endsWithUnescapedBackslash = false;
      return;
    }

    parts.push(token.raw);
    endsWithUnescapedBackslash = token.kind === 'text' && token.raw.endsWith('\\');
  });

  return changed ? parts.join('') : text;
}

/**
 * Extract every link in `text`, including bracketed, masked, and code-quoted links.
 * Used on given sources (the user's message and the character's own card).
 */
export function extractLinks(text: string): string[] {
  const links: string[] = [];
  scanReplyLinkTokens(text, text.length, true, token => {
    if (token.kind === 'autolink' || token.kind === 'link') {
      links.push(token.url);
    }
  });
  return links;
}

/**
 * Extract only links that Discord would treat as live and unbracketed
 * (outside closed code spans/fences and not already in `<...>`).
 */
export function extractBareLinks(text: string): string[] {
  const links: string[] = [];
  scanReplyLinkTokens(text, text.length, false, token => {
    if (token.kind === 'link') {
      links.push(token.url);
    }
  });
  return links;
}

/**
 * Wrap any link not in `given` in angle brackets so Discord shows no preview.
 * Overlong links (> OVERLONG_LINK_LENGTH) drop their scheme and brackets instead.
 *
 * Invariant: the result holds no bare link that is not given, and running it
 * again changes nothing. Repeats until a fixed point (bounded by
 * `MAX_BRACKET_PASSES`); if the bound is ever reached with the text still
 * changing, fails closed by stripping all link schemes via `stripSchemes`.
 */
export function bracketUngivenLinks(text: string, given: ReadonlySet<string>): string {
  let current = text;
  for (let pass = 0; pass < MAX_BRACKET_PASSES; pass += 1) {
    const next = bracketPass(current, given);
    if (next === current) {
      return current;
    }
    current = next;
  }
  return stripSchemes(current);
}

/**
 * Remove angle brackets from `<https://...>` autolinks outside closed code spans/fences.
 * Used before sending text to speech providers.
 */
export function unbracketLinks(text: string): string {
  const parts: string[] = [];
  let changed = false;

  scanReplyLinkTokens(text, text.length, false, token => {
    if (token.kind === 'autolink') {
      parts.push(token.url);
      changed = true;
    } else if (token.kind === 'link') {
      parts.push(token.url, token.suffix);
    } else {
      parts.push(token.raw);
    }
  });

  return changed ? parts.join('') : text;
}
