/**
 * Shared left-to-right tokenizer for reply link scanning.
 *
 * A link the character was not given is sent in angle brackets, so Discord
 * shows no preview. One tokenizer serves link extraction, bare-link
 * extraction, bracketing, and unbracketing.
 */

/** Links longer than this cannot survive Discord's 2,000-character split intact. */
export const OVERLONG_LINK_LENGTH = 1900;

/** Maximum characters scanned inside a masked link title (Discord's message limit). */
const MAX_TITLE_SCAN_LENGTH = 2000;

const WORD_OR_SPACE_RE = /[\w\s]/;
const WHITESPACE_RE = /\s/;
const AUTOLINK_RE = /<(https?:\/\/[^\s<>]+)>/iy;
const LINK_RE = /https?:\/\/[^\s<]+/iy;

const TRIM_CHARS: ReadonlySet<string> = new Set([
  '"',
  "'",
  ')',
  ']',
  ',',
  '.',
  ';',
  ':',
  '!',
  '?',
  '*',
  '_',
  '~',
  '|',
  '`',
]);

export type ReplyLinkToken =
  | { kind: 'text'; raw: string }
  | { kind: 'escape'; raw: string }
  | { kind: 'code'; raw: string }
  | { kind: 'autolink'; raw: string; url: string }
  | {
      kind: 'link';
      url: string;
      suffix: string;
      isMaskedTarget: boolean;
      maskedFollowerOk: boolean;
    };

export type ReplyLinkTokenVisitor = (token: ReplyLinkToken) => void;

/** Measure a run of backticks starting at `start`. */
function backtickRunEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && text[end] === '`') {
    end += 1;
  }
  return end;
}

/**
 * Find a closing backtick run of exact length `runLen` on the same line, or -1.
 * Do not use `isInsideCodeSpan`: it counts an unclosed backtick run as code, which is wrong here.
 */
function findClosingInlineRun(text: string, from: number, runLen: number): number {
  let p = from;
  while (p < text.length) {
    const ch = text[p];
    if (ch === '\n' || ch === '\r') {
      return -1;
    }
    if (ch === '`') {
      const end = backtickRunEnd(text, p);
      if (end - p === runLen) {
        return p;
      }
      p = end;
      continue;
    }
    p += 1;
  }
  return -1;
}

/** Find the first unbalanced `)` in `text[start..end)`, or -1 if all are balanced. */
function findFirstUnbalancedCloseParen(text: string, start: number, end: number): number {
  let depth = 0;
  for (let p = start; p < end; p += 1) {
    const ch = text[p];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      if (depth === 0) {
        return p;
      }
      depth -= 1;
    }
  }
  return -1;
}

/** Build clamped open-paren depth after each prefix of `text[start..limit)`. */
function buildParenDepthPrefix(text: string, start: number, limit: number): Int32Array {
  const len = limit - start;
  const depths = new Int32Array(len + 1);
  let depth = 0;
  for (let k = 0; k < len; k += 1) {
    const ch = text[start + k];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')' && depth > 0) {
      depth -= 1;
    }
    depths[k + 1] = depth;
  }
  return depths;
}

/** Trim trailing punctuation from `text[start..rawEnd)`, keeping a balanced `)`. */
function trimTrailingLinkPunctuation(text: string, start: number, rawEnd: number): number {
  let end = rawEnd;
  let prefixDepths: Int32Array | null = null;
  while (end > start) {
    const last = text[end - 1];
    if (!TRIM_CHARS.has(last)) {
      break;
    }
    if (last === ')') {
      prefixDepths ??= buildParenDepthPrefix(text, start, end - 1);
      if (prefixDepths[end - 1 - start] > 0) {
        break;
      }
    }
    end -= 1;
  }
  return end;
}

/** Skip horizontal spaces and tabs starting at `from`. */
function skipSpaces(text: string, from: number): number {
  let p = from;
  while (p < text.length && (text[p] === ' ' || text[p] === '\t')) {
    p += 1;
  }
  return p;
}

/** Scan past a single-line quoted or parenthesized link title starting at `from`, or -1. */
function scanTitleEnd(text: string, from: number, closeQuote: string): number {
  const limit = Math.min(text.length, from + MAX_TITLE_SCAN_LENGTH);
  let p = from;
  while (p < limit && text[p] !== closeQuote) {
    if (text[p] === '\n' || text[p] === '\r') {
      return -1;
    }
    if (text[p] === '\\' && p + 1 < limit) {
      p += 2;
      continue;
    }
    p += 1;
  }
  return p < limit && text[p] === closeQuote ? p + 1 : -1;
}

/** Find the closing `)` of a masked link target (with optional title), or -1. */
function findMaskedCloseParen(text: string, from: number): number {
  let p = skipSpaces(text, from);
  if (p >= text.length) {
    return -1;
  }
  if (text[p] === ')') {
    return p;
  }
  const quote = text[p];
  if (quote !== '"' && quote !== "'" && quote !== '(') {
    return -1;
  }
  const afterTitle = scanTitleEnd(text, p + 1, quote === '(' ? ')' : quote);
  if (afterTitle === -1) {
    return -1;
  }
  p = skipSpaces(text, afterTitle);
  return p < text.length && text[p] === ')' ? p : -1;
}

/** Whether a masked link's closing `)` is followed by whitespace, end of text, or trim punctuation. */
function hasValidMaskedFollower(text: string, rawEnd: number): boolean {
  const closePos = findMaskedCloseParen(text, rawEnd);
  if (closePos === -1) {
    return false;
  }
  const after = closePos + 1;
  if (after >= text.length) {
    return true;
  }
  const ch = text[after];
  return WHITESPACE_RE.test(ch) || TRIM_CHARS.has(ch);
}

/** Try to match a link at `start`; returns the parsed link token and next index, or null. */
function tryMatchLink(
  text: string,
  start: number,
  isMaskedTarget: boolean
): { token: Extract<ReplyLinkToken, { kind: 'link' }>; nextIndex: number } | null {
  LINK_RE.lastIndex = start;
  const match = LINK_RE.exec(text);
  if (match === null) {
    return null;
  }
  const schemeLen = text[start + 4] === ':' ? 7 : 8;
  let rawEnd = start + match[0].length;

  const gtIdx = text.indexOf('>', start);
  if (gtIdx !== -1 && gtIdx < rawEnd) {
    rawEnd = gtIdx;
  }
  const maskedSepIdx = text.indexOf('](', start);
  if (maskedSepIdx !== -1 && maskedSepIdx < rawEnd) {
    rawEnd = maskedSepIdx;
  }
  if (isMaskedTarget) {
    const unbalancedClose = findFirstUnbalancedCloseParen(text, start, rawEnd);
    if (unbalancedClose !== -1) {
      rawEnd = unbalancedClose;
    }
  }

  const trimmedEnd = trimTrailingLinkPunctuation(text, start, rawEnd);
  if (trimmedEnd <= start + schemeLen) {
    return null;
  }

  return {
    token: {
      kind: 'link',
      url: text.slice(start, trimmedEnd),
      suffix: text.slice(trimmedEnd, rawEnd),
      isMaskedTarget,
      maskedFollowerOk: isMaskedTarget ? hasValidMaskedFollower(text, rawEnd) : false,
    },
    nextIndex: rawEnd,
  };
}

/** Handle a backtick at `start`: closed fence, closed inline code span, or unclosed run. */
function handleBacktick(
  text: string,
  start: number,
  wholeTextLength: number,
  scanCodeContents: boolean,
  emit: ReplyLinkTokenVisitor
): { matchedCode: boolean; nextIndex: number } {
  if (text[start + 1] === '`' && text[start + 2] === '`') {
    const closeIdx = text.indexOf('```', start + 3);
    if (closeIdx !== -1) {
      const end = closeIdx + 3;
      if (scanCodeContents) {
        emit({ kind: 'text', raw: '```' });
        scanReplyLinkTokens(text.slice(start + 3, closeIdx), wholeTextLength, true, emit);
        emit({ kind: 'text', raw: '```' });
      } else {
        emit({ kind: 'code', raw: text.slice(start, end) });
      }
      return { matchedCode: true, nextIndex: end };
    }
  }

  const runEnd = backtickRunEnd(text, start);
  const runLen = runEnd - start;
  const closePos = findClosingInlineRun(text, runEnd, runLen);
  if (closePos === -1) {
    return { matchedCode: false, nextIndex: runEnd };
  }

  const inner = text.slice(runEnd, closePos);
  const end = closePos + runLen;
  const splitExposed = wholeTextLength > OVERLONG_LINK_LENGTH && WHITESPACE_RE.test(inner);
  if (scanCodeContents || splitExposed) {
    const ticks = text.slice(start, runEnd);
    emit({ kind: 'text', raw: ticks });
    scanReplyLinkTokens(inner, wholeTextLength, scanCodeContents, emit);
    emit({ kind: 'text', raw: ticks });
  } else {
    emit({ kind: 'code', raw: text.slice(start, end) });
  }
  return { matchedCode: true, nextIndex: end };
}

interface ScanCursor {
  i: number;
  textStart: number;
  prevWasCloseBracket: boolean;
  afterMaskedOpen: boolean;
}

/** Try matching rules 1, 4, or 5 at cursor `state.i`. Returns true if a token was emitted. */
function tryMatchNonCodeToken(
  text: string,
  state: ScanCursor,
  emit: ReplyLinkTokenVisitor,
  flushText: (end: number) => void
): boolean {
  const ch = text[state.i];

  // 1. Escape pair: backslash + character that is neither word nor whitespace
  if (ch === '\\' && state.i + 1 < text.length && !WORD_OR_SPACE_RE.test(text[state.i + 1])) {
    flushText(state.i);
    emit({ kind: 'escape', raw: text.slice(state.i, state.i + 2) });
    state.i += 2;
    return true;
  }

  // 4. Autolink `<https?://[^\s<>]+>`
  if (ch === '<') {
    AUTOLINK_RE.lastIndex = state.i;
    const match = AUTOLINK_RE.exec(text);
    if (match !== null) {
      flushText(state.i);
      emit({ kind: 'autolink', raw: match[0], url: match[1] });
      state.i += match[0].length;
      return true;
    }
  }

  // 5. Bare or masked link
  if (ch === 'h' || ch === 'H') {
    const matched = tryMatchLink(text, state.i, state.afterMaskedOpen);
    if (matched !== null) {
      flushText(state.i);
      emit(matched.token);
      state.i = matched.nextIndex;
      return true;
    }
  }

  return false;
}

/** Advance bracket-context flags for one ordinary character. */
function advanceOrdinaryChar(ch: string, state: ScanCursor): void {
  if (ch === ']') {
    state.prevWasCloseBracket = true;
    state.afterMaskedOpen = false;
  } else if (ch === '(' && state.prevWasCloseBracket) {
    state.prevWasCloseBracket = false;
    state.afterMaskedOpen = true;
  } else {
    state.prevWasCloseBracket = false;
    state.afterMaskedOpen = false;
  }
  state.i += 1;
}

/**
 * Single shared left-to-right tokenizer for all four link helpers.
 * Order at each position: escape pair -> closed fence -> closed inline code ->
 * autolink `<url>` -> bare/masked link `https?://...`.
 */
export function scanReplyLinkTokens(
  text: string,
  wholeTextLength: number,
  scanCodeContents: boolean,
  emit: ReplyLinkTokenVisitor
): void {
  const state: ScanCursor = {
    i: 0,
    textStart: 0,
    prevWasCloseBracket: false,
    afterMaskedOpen: false,
  };

  const flushText = (end: number): void => {
    if (end > state.textStart) {
      emit({ kind: 'text', raw: text.slice(state.textStart, end) });
    }
  };

  while (state.i < text.length) {
    if (text[state.i] === '`') {
      const buffered: ReplyLinkToken[] = [];
      const res = handleBacktick(text, state.i, wholeTextLength, scanCodeContents, tok => {
        buffered.push(tok);
      });
      state.prevWasCloseBracket = false;
      state.afterMaskedOpen = false;
      if (res.matchedCode) {
        flushText(state.i);
        for (const tok of buffered) {
          emit(tok);
        }
        state.textStart = res.nextIndex;
      }
      state.i = res.nextIndex;
      continue;
    }

    if (tryMatchNonCodeToken(text, state, emit, flushText)) {
      state.prevWasCloseBracket = false;
      state.afterMaskedOpen = false;
      state.textStart = state.i;
      continue;
    }

    advanceOrdinaryChar(text[state.i], state);
  }

  flushText(text.length);
}
