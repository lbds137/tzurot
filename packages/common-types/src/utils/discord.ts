/**
 * Discord-specific utility functions
 */

import { BOT_FOOTER_PATTERNS, DISCORD_MENTIONS } from '../constants/discord.js';

/**
 * Leading-mention pattern — matches one mention (user, role, channel, or
 * text-rendered `@name`) at the start of a string with surrounding whitespace.
 * Used by `findLeadingMentionsEnd` to loop-skip stacked mentions.
 */
const LEADING_MENTIONS_RE = new RegExp(`^\\s*${DISCORD_MENTIONS.ANY_PATTERN}\\s*`);

const DISCORD_MAX_MESSAGE_LENGTH = 2000;

/** Default ellipsis for truncated text */
const DEFAULT_ELLIPSIS = '…';

/**
 * Truncates text to a maximum length, adding ellipsis if truncated.
 *
 * @param text - The text to truncate
 * @param maxLength - Maximum length including ellipsis (must be > ellipsis length)
 * @param ellipsis - String to append when truncated (default: '…')
 * @returns The truncated text, or original if within limit
 *
 * @example
 * truncateText('Hello World', 8) // 'Hello W…'
 * truncateText('Hi', 8) // 'Hi' (no truncation needed)
 * truncateText('Long text here', 10, '...') // 'Long te...'
 */
export function truncateText(
  text: string,
  maxLength: number,
  ellipsis: string = DEFAULT_ELLIPSIS
): string {
  // Defensive checks for text parameter
  if (!text || typeof text !== 'string') {
    return '';
  }

  // Defensive checks for ellipsis parameter
  if (typeof ellipsis !== 'string') {
    ellipsis = DEFAULT_ELLIPSIS;
  }

  // Defensive checks for maxLength parameter
  // Handle NaN, negative, and non-finite values
  if (!Number.isFinite(maxLength) || maxLength < 0) {
    return '';
  }

  // Ensure maxLength is an integer (floor it)
  maxLength = Math.floor(maxLength);

  if (maxLength === 0) {
    return '';
  }

  if (maxLength <= ellipsis.length) {
    // Can't fit anything useful, just return ellipsis truncated
    return ellipsis.slice(0, maxLength);
  }

  if (text.length <= maxLength) {
    return text;
  }

  // Truncate and add ellipsis
  return text.slice(0, maxLength - ellipsis.length) + ellipsis;
}

/** State for chunk accumulation during splitting */
interface ChunkState {
  chunks: string[];
  currentChunk: string;
  /**
   * Whether a FORCE-split (an unbroken token wider than the budget) marks its
   * fragments with a trailing '...'. Carried on the state rather than passed
   * down as another parameter so the chain stays under the max-params cap.
   * Callers that persist or re-assemble the fragments turn it off; see
   * {@link SplitMessageOptions.decorateForcedSplits}.
   */
  decorateForcedSplits: boolean;
}

/**
 * Force-splits a long word (like a URL) that exceeds maxLength
 *
 * With `decorate` off the fragments carry no marker AND give up the 10-char
 * reserve, which exists only to make room for that marker: the fragments then
 * concatenate back to exactly the input word. Pinned by 'concatenates back to
 * the exact input when decoration is off' in `discord.test.ts`.
 * @internal
 */
function splitLongWord(word: string, maxLength: number, decorate: boolean): string[] {
  const wordChunks: string[] = [];
  // Floor of 1: a maxLength ≤ 10 would otherwise yield a non-positive step
  // and loop forever on an unsplittable word.
  const chunkSize = decorate ? Math.max(1, maxLength - 10) : Math.max(1, maxLength);
  for (let i = 0; i < word.length; i += chunkSize) {
    const fragment = word.slice(i, i + chunkSize);
    wordChunks.push(decorate ? fragment + '...' : fragment);
  }
  return wordChunks;
}

/**
 * Processes words into chunks, handling long words by force-splitting
 * @internal
 */
function processWordsIntoChunks(words: string[], maxLength: number, state: ChunkState): void {
  for (const word of words) {
    if (word.length > maxLength) {
      // Flush current chunk before adding split word pieces
      if (state.currentChunk) {
        state.chunks.push(state.currentChunk.trim());
        state.currentChunk = '';
      }
      state.chunks.push(...splitLongWord(word, maxLength, state.decorateForcedSplits));
    } else if ((state.currentChunk + ' ' + word).length > maxLength) {
      state.chunks.push(state.currentChunk.trim());
      state.currentChunk = word;
    } else {
      state.currentChunk = state.currentChunk ? state.currentChunk + ' ' + word : word;
    }
  }
}

/**
 * Processes sentences into chunks, splitting on words if needed
 * @internal
 */
function processSentencesIntoChunks(
  sentences: string[],
  maxLength: number,
  state: ChunkState
): void {
  for (const sentence of sentences) {
    if (sentence.length > maxLength) {
      // Flush current chunk before word splitting
      if (state.currentChunk) {
        state.chunks.push(state.currentChunk.trim());
        state.currentChunk = '';
      }
      const words = sentence.split(/\s+/);
      processWordsIntoChunks(words, maxLength, state);
    } else if ((state.currentChunk + ' ' + sentence).length > maxLength) {
      state.chunks.push(state.currentChunk.trim());
      state.currentChunk = sentence;
    } else {
      state.currentChunk = state.currentChunk ? state.currentChunk + ' ' + sentence : sentence;
    }
  }
}

/**
 * Internal helper: splits text at natural boundaries (paragraphs, sentences, words)
 * This is an implementation detail - use splitMessage() for the public API
 * @internal
 */
function splitAtNaturalBoundaries(
  content: string,
  maxLength = DISCORD_MAX_MESSAGE_LENGTH,
  decorateForcedSplits = true
): string[] {
  if (content.length <= maxLength) {
    return [content];
  }

  const state: ChunkState = { chunks: [], currentChunk: '', decorateForcedSplits };

  // First try to split on double newlines (paragraphs)
  const paragraphs = content.split(/\n\n+/);

  for (const paragraph of paragraphs) {
    if (paragraph.length > maxLength) {
      // Flush current chunk before processing long paragraph
      if (state.currentChunk) {
        state.chunks.push(state.currentChunk.trim());
        state.currentChunk = '';
      }
      // Split long paragraph on sentences
      const sentences = paragraph.split(/(?<=[.!?])\s+/);
      processSentencesIntoChunks(sentences, maxLength, state);
    } else if ((state.currentChunk + '\n\n' + paragraph).length > maxLength) {
      // Paragraph fits but would exceed limit with current chunk
      state.chunks.push(state.currentChunk.trim());
      state.currentChunk = paragraph;
    } else {
      // Add paragraph to current chunk
      state.currentChunk = state.currentChunk ? state.currentChunk + '\n\n' + paragraph : paragraph;
    }
  }

  // Don't forget the last chunk
  if (state.currentChunk) {
    state.chunks.push(state.currentChunk.trim());
  }

  return state.chunks.filter(chunk => chunk.length > 0);
}

/**
 * Splits a message for Discord's character limit while preserving code blocks
 *
 * This is the main entry point for message splitting. It:
 * 1. Preserves code blocks (``` ```) when possible
 * 2. Falls back to natural boundary splitting (paragraphs, sentences, words)
 * 3. Force-splits only when absolutely necessary
 *
 * @param content - The content to split
 * @param maxLength - Maximum length per chunk (default: Discord's 2000 char limit)
 * @param opts - See {@link SplitMessageOptions}
 */
/** Budget reserved on fallback re-splits for the markers rebalanceFences adds
 * (a closing fence plus a re-opening fence with a language tag; tags are
 * clamped to LANG_TAG_MAX so the budget always covers them).
 *
 * Taken only on the DECORATED path. With `decorateForcedSplits` off nothing is
 * spliced in, so there is nothing to reserve for and the re-split runs at the
 * full budget — see {@link SplitMessageOptions.decorateForcedSplits}. */
const FENCE_REBALANCE_HEADROOM = 32;
/** Longest language tag carried onto a continuation chunk (headroom math:
 * 3 close + newline + 3 open + tag + newline = 8 + tag ≤ 32 - margin). */
const LANG_TAG_MAX = 16;

/** Options for {@link splitMessage}. */
export interface SplitMessageOptions {
  /**
   * Add synthetic markup where content had to be cut mid-structure. Two
   * mechanisms, both governed by this one flag:
   * - a trailing '...' on each fragment of a FORCE-split — an unbroken token
   *   wider than the budget, e.g. a long URL or a base64 run;
   * - re-closing and re-opening fence markers (```) spliced around a cut that
   *   lands inside a code block, so each fragment renders as valid markdown.
   *
   * Defaults to `true`, which suits a display-only sender: the markup tells a
   * reader the content was cut and keeps the rendering intact. Turn it OFF when
   * the chunks are stored, re-sent, or re-assembled as the user's own text — the
   * markup is otherwise written into that copy verbatim and cannot be told apart
   * from what the user typed.
   *
   * With it off, NO synthetic markup of any kind is added, so the fragments
   * always concatenate back to exactly the input. The cost is that a cut landing
   * inside a code block renders unbalanced across the chunked display — the same
   * "an unmarked cut is the honest rendering" trade this option already makes for
   * the force-split marker.
   */
  decorateForcedSplits?: boolean;
}

export function splitMessage(
  content: string,
  maxLength = DISCORD_MAX_MESSAGE_LENGTH,
  opts: SplitMessageOptions = {}
): string[] {
  const { decorateForcedSplits = true } = opts;
  // Defensive check: handle undefined/null/non-string input
  // Utility functions should be robust to bad input
  if (!content || typeof content !== 'string') {
    return [];
  }

  const codeBlockRegex = /```[\s\S]*?```/g;
  if (!codeBlockRegex.test(content)) {
    return splitAtNaturalBoundaries(content, maxLength, decorateForcedSplits);
  }
  codeBlockRegex.lastIndex = 0;

  // Choose a placeholder prefix absent from the input so literal text cannot collide.
  let placeholderPrefix = '__CODE_BLOCK_';
  while (content.includes(placeholderPrefix)) {
    placeholderPrefix += '_';
  }

  // Replace code blocks with placeholders in a single pass to protect them during splitting.
  const codeBlocks: string[] = [];
  const processedContent = content.replace(codeBlockRegex, block => {
    const index = codeBlocks.length;
    codeBlocks.push(block);
    return `${placeholderPrefix}${index}__`;
  });

  // Split the content with placeholders
  const chunks = splitAtNaturalBoundaries(processedContent, maxLength, decorateForcedSplits);

  // Restore code blocks using a function replacement to preserve `$` sequences literally.
  const restoredChunks = chunks.map(chunk => {
    let restoredChunk = chunk;
    codeBlocks.forEach((block, index) => {
      restoredChunk = restoredChunk.replace(`${placeholderPrefix}${index}__`, () => block);
    });
    return restoredChunk;
  });

  // Check if any restored chunks exceed the limit (can happen if code block is large)
  // If so, re-split those chunks — the block WILL be cut. On the decorated path the
  // split runs with headroom for the fence markers rebalanceFences adds, and the
  // rebalance pass re-closes/re-opens the fence at each boundary so every chunk
  // renders valid markdown on its own. Undecorated, the rebalance is skipped
  // entirely (splicing fences the user never typed is the same injection the
  // option exists to prevent, just via markup instead of '...'), and with nothing
  // to splice in the re-split takes the full budget.
  const finalChunks: string[] = [];
  for (const chunk of restoredChunks) {
    if (chunk.length > maxLength) {
      if (!decorateForcedSplits) {
        finalChunks.push(...splitAtNaturalBoundaries(chunk, maxLength, false));
        continue;
      }
      // Rebalance ONLY this oversized chunk's own fragments — running the
      // parity heuristic across never-split chunks would let a stray
      // unpaired ``` elsewhere in the message inject phantom fences into
      // content the splitter never touched.
      const budget = Math.max(1, maxLength - FENCE_REBALANCE_HEADROOM);
      finalChunks.push(...rebalanceFences(splitAtNaturalBoundaries(chunk, budget, true)));
    } else {
      finalChunks.push(chunk);
    }
  }

  return finalChunks;
}

/**
 * Line-oriented chunker for content whose newlines are load-bearing —
 * markdown bullet lists, generated report sections, anything a reader parses
 * by line.
 *
 * Why this exists next to {@link splitMessage}: `splitMessage` splits on
 * paragraphs (`/\n\n+/`), so a blank-line-free block over the cap falls
 * through to its sentence- and word-splitting passes, which re-join fragments
 * with SPACES — every internal newline in that block is lost. This function
 * accumulates whole lines and joins them only with the `\n` that separated
 * them in the source. The newline-loss difference between the two is pinned
 * by the `splitMessageByLines` vs `splitMessage` pair in `discord.test.ts`
 * ('keeps every newline in a blank-line-free bullet block over the cap' and
 * 'differs from splitMessage, which flattens the same fixture').
 *
 * Unlike {@link splitMessage}, this does NOT protect or rebalance triple-
 * backtick code fences across chunk boundaries — a fenced block split between
 * two chunks renders as broken markdown in the second. Line-oriented report
 * content is not fence-free in practice — the db-sync report wraps its
 * per-table stats in a fence and still needs this function, because
 * `splitMessage` destroys the rest of that report. A caller in that position
 * accepts an unbalanced fence across the straddled pair, or re-closes it
 * itself.
 *
 * A chunk may be the empty string, when a blank source line lands alone at a
 * forced boundary. That is content, not noise: callers that cannot transmit
 * an empty string filter at their own boundary rather than having this drop
 * the line.
 *
 * A single source line longer than `maxLength` cannot be preserved intact, so
 * it is delegated to the same natural-boundary splitter `splitMessage` uses
 * (newline-flattening is moot within one line). That fallback re-flows
 * whitespace the way `splitMessage` does — it word-splits and rejoins with
 * single spaces, trimming each fragment — so an individually over-cap line
 * loses its indentation and internal runs of whitespace. Whole-line
 * preservation below is what this function guarantees; the fallback is a
 * last resort, pinned by 'force-splits a single over-cap line, re-flowing
 * its whitespace' in `discord.test.ts`. One case in that fallback loses the
 * line rather than re-flowing it: an over-cap line of ONLY whitespace splits
 * into empty words, so the shared splitter emits nothing for it. There is no
 * content to preserve and no way to emit it under the cap, so it is dropped —
 * stated here because the whole-line guarantee above otherwise reads as
 * absolute. Pinned by 'drops an over-cap whitespace-only line'.
 *
 * @param content - The content to split
 * @param maxLength - Maximum length per chunk (default: Discord's 2000 char limit)
 */
export function splitMessageByLines(
  content: string,
  maxLength = DISCORD_MAX_MESSAGE_LENGTH
): string[] {
  // Same defensive contract as splitMessage: bad input yields no chunks.
  if (!content || typeof content !== 'string') {
    return [];
  }

  const chunks: string[] = [];
  // A buffer of LINES rather than a joined string, so "no lines yet" stays
  // distinguishable from "one blank line so far" — a blank line landing on a
  // chunk boundary is content and must not be swallowed.
  let pending: string[] = [];
  let pendingLength = 0;

  const flush = (): void => {
    if (pending.length > 0) {
      chunks.push(pending.join('\n'));
      pending = [];
      pendingLength = 0;
    }
  };

  for (const line of content.split('\n')) {
    if (line.length > maxLength) {
      // Unrepresentable as a whole line — flush, then force-split just it.
      flush();
      chunks.push(...splitAtNaturalBoundaries(line, maxLength));
      continue;
    }
    // +1 for the '\n' that would rejoin this line to the pending ones.
    const separatorCost = pending.length > 0 ? 1 : 0;
    if (pendingLength + separatorCost + line.length > maxLength) {
      flush();
    }
    // Recomputed, NOT reused from `separatorCost` — `flush()` above may have
    // just emptied `pending`, in which case this line starts a chunk and costs
    // no separator. Collapsing these two into one variable overcounts
    // `pendingLength` by 1 after every flush, desyncing it from the real
    // `pending.join('\n').length` and cutting chunks early.
    pendingLength += (pending.length > 0 ? 1 : 0) + line.length;
    pending.push(line);
  }

  flush();

  // Returned unfiltered, deliberately — splitMessage drops empty chunks here,
  // but this function must not. A blank line that triggers a flush lands alone
  // in `pending`, and a second flush (end of input, or a following over-cap
  // line) emits it as a chunk whose whole content is ''. Filtering that away
  // deletes a source line, breaking the whole-line guarantee above. `flush()`
  // already refuses to push an EMPTY buffer, so nothing spurious reaches
  // `chunks` for a filter to remove. Callers that cannot transmit an empty
  // string filter at their own boundary. Pinned by 'keeps a blank line that
  // lands alone at a forced chunk boundary'.
  return chunks;
}

/**
 * Re-balance code fences across the FRAGMENTS of one force-split oversized
 * chunk. A fragment with an ODD number of ``` markers ends inside a fence
 * (the re-split cut it): close the fence at that fragment's end and re-open
 * it — carrying the language tag — at the start of the next, so no fragment
 * renders as an unterminated code block. Scope matters: the parity heuristic
 * is only sound within a group that genuinely contained a cut fence — it
 * must never run across untouched chunks, where a stray unpaired ``` would
 * read as an open fence and earn phantom markers.
 */
function rebalanceFences(chunks: string[]): string[] {
  const out: string[] = [];
  let openLang: string | null = null; // non-null = the previous chunk ended mid-fence
  for (const chunk of chunks) {
    let text: string = openLang !== null ? '```' + openLang + '\n' + chunk : chunk;
    if ((text.match(/```/g) ?? []).length % 2 === 1) {
      const lastOpen = text.lastIndexOf('```');
      openLang = (/^```([A-Za-z0-9+#.-]*)/.exec(text.slice(lastOpen))?.[1] ?? '').slice(
        0,
        LANG_TAG_MAX
      );
      text = text + '\n```';
    } else {
      openLang = null;
    }
    out.push(text);
  }
  return out;
}

/**
 * Strip bot-added footer lines from content.
 *
 * Only removes our specific footer patterns (model indicator, guest mode,
 * auto-response), not user `-#` formatting.
 *
 * @param content - Message content that may contain bot footers
 * @returns Content with bot footers removed
 */
export function stripBotFooters(content: string): string {
  let result = content;
  for (const pattern of Object.values(BOT_FOOTER_PATTERNS)) {
    // Reset lastIndex since patterns have 'g' flag
    pattern.lastIndex = 0;
    result = result.replace(pattern, '');
  }
  return result;
}

/**
 * Pattern for DM personality prefix added by DiscordResponseSender.
 * Format: **Display Name:** at the start of the message
 *
 * This prefix is added for DM messages so users can see which personality
 * is responding (since webhooks don't work in DMs). However, it should
 * NOT be stored in conversation history - it pollutes long-term memory.
 *
 * The ONE pattern behind both `stripDmPrefix` and `extractMessagePrefixName`,
 * deliberately: "the name the extractor recovers is strippable by the
 * stripper" is an invariant callers compose (extract → compare → strip), and
 * two separately-maintained regexes would have to agree on match boundaries
 * forever. The capture group costs the stripper nothing.
 */
const DM_PREFIX_PATTERN = /^\*\*([^*]+):\*\*\s*/;

/**
 * Strip the DM personality prefix from message content.
 *
 * In DMs, we add "**Display Name:** " prefix for display purposes.
 * This should be stripped when syncing back to conversation history.
 *
 * @param content - Message content that may have DM prefix
 * @returns Content with DM prefix removed
 */
export function stripDmPrefix(content: string): string {
  return content.replace(DM_PREFIX_PATTERN, '');
}

/**
 * Extract the display name from a bot-added `**Name:** ` prefix, or `null` if
 * the content has no such prefix.
 *
 * The same `channel.send("**Name:** …")` shape is used by two distinct bot
 * paths, so the recovered name means different things depending on the path —
 * the caller knows which it is from the message's author/registry status:
 *  - DM personality response → the name is the PERSONALITY's display name.
 *  - slash-command / chime-in relay echo → the name is the USER's display name.
 *
 * The safe scope depends on what the caller does with the result:
 *  - ATTRIBUTION (treating the name as the message's real author) is scoped to
 *    messages WE authored, the same contract as
 *    {@link normalizeMessageForContext} — a real user typing literal
 *    `**foo:** bar` would otherwise be mis-attributed.
 *  - EQUALITY COMPARISON against an already-resolved attribution is safe on any
 *    content, including a real user's, because a non-match changes nothing. The
 *    quote renderer uses it this way to detect a prefix that merely duplicates
 *    the attribution it already carries.
 */
export function extractMessagePrefixName(content: string): string | null {
  const match = DM_PREFIX_PATTERN.exec(content);
  return match !== null ? match[1].trim() : null;
}

/**
 * Canonical normalization for a message's content before it enters LLM context.
 *
 * This is the SINGLE source of truth for the content-cleaning every
 * context-building path must apply — the live Discord fetch
 * (`DiscordChannelFetcher`) and the DB-sync diff (`conversationSyncDiff`) both
 * route through it so the steps can't drift between paths (the drift between
 * those two is exactly what leaked footers / left relay prefixes in the model
 * context). Apply ONLY to messages WE authored (our bot user or our personality
 * webhooks); real users' `-#`/`**…:**` text is theirs and must be left intact.
 *
 * Steps, in order:
 * 1. Strip the relay / DM `**Name:** ` prefix the bot adds for slash-command
 *    and DM visibility (`stripDmPrefix`).
 * 2. Strip our `-#` subtext footers — model indicator, incognito/focus mode,
 *    auto-response, transcription attribution (`stripBotFooters`).
 *
 * The two sub-functions differ in how safe they are if mis-applied:
 * `stripBotFooters` is pattern-specific enough (modulo the `MODEL` pattern's
 * documented ACCEPTED WIDENING) that it rarely touches legitimate user
 * content even when called on a message we didn't author. `stripDmPrefix` is
 * NOT — `DM_PREFIX_PATTERN` matches any leading bold `**Name:** ` opener,
 * including one a real user typed. That is exactly why this combined
 * function is scoped to messages WE authored: `stripDmPrefix`'s safety
 * depends entirely on that scoping, not on its own pattern.
 */
export function normalizeMessageForContext(content: string): string {
  return stripBotFooters(stripDmPrefix(content));
}

/**
 * Find the first index of `s` that is NOT part of a leading Discord mention
 * or the whitespace surrounding one. Skips stacked mentions in a loop, so
 * `@Bot\n<@adminId> hello` returns the index of `h`.
 *
 * Handles all Discord mention formats uniformly:
 *   - User: `<@123>` or `<@!123>` (nickname-bang variant)
 *   - Role: `<@&123>`
 *   - Channel: `<#123>`
 *   - Text-rendered form: `@name` (any @-prefixed whitespace-delimited token)
 *
 * @param s - The string to scan
 * @param from - Starting index (default 0)
 * @returns The index of the first non-mention, non-leading-whitespace char
 *
 * @example
 * findLeadingMentionsEnd('@Bot hello')                 // 5
 * findLeadingMentionsEnd('<@123> <#456> hi')           // 14
 * findLeadingMentionsEnd('plain text')                 // 0
 */
export function findLeadingMentionsEnd(s: string, from = 0): number {
  let i = from;
  while (true) {
    const match = LEADING_MENTIONS_RE.exec(s.substring(i));
    if (match === null) {
      return i;
    }
    i += match[0].length;
  }
}

/**
 * Strip all leading Discord mentions (and surrounding whitespace) from `s`.
 * See {@link findLeadingMentionsEnd} for the mention formats recognized.
 *
 * @example
 * stripLeadingMentions('@Bot hello')        // 'hello'
 * stripLeadingMentions('<@123> <@456> hi')  // 'hi'
 * stripLeadingMentions('plain text')        // 'plain text'
 */
export function stripLeadingMentions(s: string): string {
  return s.substring(findLeadingMentionsEnd(s));
}
