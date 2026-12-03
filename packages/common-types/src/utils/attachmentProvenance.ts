/**
 * Attachment provenance: the bracket-delimited headers (`[Image: name]`,
 * `[Audio: name]`, `[File: name]`, …) both services emit before an
 * attachment's content, the display-label vocabulary those headers draw
 * from, and the two sanitizers that keep a filename or a description body
 * from forging one of their own. A header under `OUTPUT_CONSTRAINTS` tells
 * the model that the text beneath it is machine-generated, not user-typed —
 * so a forged header is a forged attribution, which is why deriving and
 * sanitizing it lives in one place both services import.
 */
import { EYE_CONFUSABLES, FILE_BACKED_CONFUSABLES } from './attachmentProvenanceConfusables.js';

/**
 * Where an image on the image path actually came from, when it was not a
 * file someone chose to upload. Absent is the ordinary case: a real upload.
 */
export type ImageSource = 'sticker' | 'link-preview';

/**
 * An image's provenance, from the producer flags on its source attachment.
 *
 * Sticker wins over embed preview. The two producers are disjoint
 * (`stickerAttachments.ts` vs. `embedImageExtractor.ts`), so the ordering
 * states a precedence rather than resolving a case that arises. Several
 * producers need the same answer — a three-line rule copied N times is how
 * the sibling mapping drifted before it was pulled here.
 *
 * Structurally typed rather than taking `AttachmentMetadata` because the
 * call sites hold several different attachment shapes and only the
 * structural signature accepts them all — `QuoteFormatter`'s own
 * `AttachmentSource` declares `contentType` optional and so is not
 * assignable to `AttachmentMetadata`, and the direct unit tests below call
 * it with bare object literals.
 */
export function imageSource(attachment: {
  isSticker?: boolean;
  isEmbedPreview?: boolean;
}): ImageSource | undefined {
  if (attachment.isSticker === true) {
    return 'sticker';
  }
  return attachment.isEmbedPreview === true ? 'link-preview' : undefined;
}

/**
 * Every literal label that can appear in an emitted attachment provenance
 * header (`[<Label>: ...]`). The emitters still spell their own labels; this
 * is the list `neutralizeHeaderMarkers` defuses, kept in step with them by
 * the coverage test in RAGUtils.test.ts (the ai-worker emitters) and by the
 * coverage test in attachmentPlaceholders.test.ts (the bot-client emitter),
 * not by the emitters reading here.
 */
export const HEADER_LABELS = [
  'Image',
  'Spoiler image',
  'Sticker',
  'Link preview',
  'File',
  'Spoiler file',
  'Audio',
  'Spoiler audio',
  'Voice message',
  'Spoiler voice message',
] as const;

/**
 * The bracket header an image-path attachment renders under —
 * `imageSource`'s shared precedence mapped to display labels, so no site
 * re-derives the mapping inline. Both services' emitters read this, which is
 * what stops them drifting from each other the way the original two
 * hand-copied mappings did.
 *
 * Precedence: sticker → 'Sticker'; link-preview → 'Link preview'; a plain
 * upload the poster marked as a spoiler → 'Spoiler image'; otherwise
 * 'Image'. A Components-V2 gallery link-preview item CAN be spoilered (the
 * poster can mark a gallery item as a spoiler independently of the plain-
 * upload flag), and link-preview wins: the header states provenance (the
 * participant shared a link, not a file), while the spoiler flag still
 * reaches the render as `spoiler="true"` on the `<image>` element — see
 * `attachmentSpoiler`. A synthetic sticker attachment is never spoilered, so
 * only the link-preview arm of this precedence resolves a case that
 * genuinely arises.
 *
 * Structurally typed for the same reason `imageSource` is.
 */
export function imageHeaderLabel(attachment: {
  isSticker?: boolean;
  isEmbedPreview?: boolean;
  isSpoiler?: boolean;
}): string {
  const source = imageSource(attachment);
  if (source === 'sticker') {
    return 'Sticker';
  }
  if (source === 'link-preview') {
    return 'Link preview';
  }
  return attachment.isSpoiler === true ? 'Spoiler image' : 'Image';
}

/**
 * The `spoiler="true"` attribute value every attachment-element producer
 * uses to carry a poster's spoiler flag — image, file, voice, and audio
 * alike, not only the image path `imageSource` mirrors. Returns `true` iff
 * the attachment is spoilered, else `undefined` — so the attribute is
 * omitted rather than rendered as `spoiler="false"`.
 */
export function attachmentSpoiler(attachment: { isSpoiler?: boolean }): true | undefined {
  return attachment.isSpoiler === true ? true : undefined;
}

/**
 * The bracket header a generic-file attachment renders under: 'Spoiler file'
 * when the poster hid it behind a spoiler, else 'File'. Parallel to
 * `imageHeaderLabel`'s spoiler arm, but files have no sticker/link-preview
 * provenance to precede it.
 */
export function fileHeaderLabel(attachment: { isSpoiler?: boolean }): string {
  return attachment.isSpoiler === true ? 'Spoiler file' : 'File';
}

/**
 * The bracket header a non-voice audio attachment renders under: 'Spoiler
 * audio' when the poster hid it behind a spoiler, else 'Audio'. Voice
 * messages use `voiceHeaderLabel` instead — a voice message's header names
 * its duration, or its file name when the duration is unknown, so one
 * attachment takes one or the other.
 */
export function audioHeaderLabel(attachment: { isSpoiler?: boolean }): string {
  return attachment.isSpoiler === true ? 'Spoiler audio' : 'Audio';
}

/**
 * The bracket header a voice message renders under: 'Spoiler voice message'
 * when the poster hid it behind a spoiler, else 'Voice message'.
 */
export function voiceHeaderLabel(attachment: { isSpoiler?: boolean }): string {
  return attachment.isSpoiler === true ? 'Spoiler voice message' : 'Voice message';
}

/**
 * Regex character-class source for the `Ps`/`Pe` characters deliberately kept
 * — spliced into a negative lookahead, not a plain list of characters. Two
 * groups: the ASCII `(` `)` `{` `}` (not look-alikes of `[` `]`, common in
 * filenames), and five quotation marks Unicode files under `Ps`/`Pe`: the
 * low-9 quotes U+201A and U+201E (`Ps`), U+301D (`Ps`), and U+301E and U+301F
 * (`Pe`). A quote cannot open or close a `[ ]` header, so stripping one buys
 * nothing and mangles quoted German, Polish or CJK filenames. Pinned by the
 * kept-quote cases in this module's colocated test file.
 */
const KEPT_CHARACTER_CLASS = '[(){}\\u201A\\u201E\\u301D\\u301E\\u301F]';

/**
 * Regex source (for a `u`-flag pattern) matching one bracket-class character:
 * any Unicode `Ps`/`Pe` character except the kept set (`KEPT_CHARACTER_CLASS`:
 * ASCII `(` `)` `{` `}` and five quotation marks).
 *
 * Ruled out: bracket-shaped characters outside `Ps`/`Pe`, e.g. the math
 * bracket pieces U+23A1 to U+23A6 (category `Sm`), pass through both
 * sanitizers. They cannot open or close a `[ ]` header the consumer parses,
 * and stripping them would mangle math filenames for nothing — the same
 * reasoning that keeps `(` and `{`. Pinned green by the corner-piece cases in
 * this module's colocated test file.
 */
const HEADER_BRACKET_CLASS_SOURCE = `(?!${KEPT_CHARACTER_CLASS})[\\p{Ps}\\p{Pe}]`;

/**
 * The opener half of the class: `Ps` minus the kept `Ps` members (ASCII `(`
 * `{` and the quotes U+201A, U+201E, U+301D), derived from the shared
 * class (`HEADER_BRACKET_CLASS_SOURCE`) so the two halves cannot drift.
 */
const HEADER_OPENER_SOURCE = `(?=\\p{Ps})${HEADER_BRACKET_CLASS_SOURCE}`;

const BRACKET_CLASS_GLOBAL = new RegExp(HEADER_BRACKET_CLASS_SOURCE, 'gu');

/**
 * Character-class body (for a `u`-flag pattern) matching one bounded invisible
 * character that could disguise a forged provenance header without changing how
 * a model reads it: Unicode `Cf` format characters (zero-width space, word
 * joiner, BOM, ZWJ, soft hyphen, bidi controls, …), every Unicode `Mn`
 * combining mark — U+034F (Combining Grapheme Joiner), the Variation Selectors
 * U+FE00–U+FE0F and U+E0100–U+E01EF, the Khmer inherent vowels U+17B4/U+17B5,
 * and general marks such as U+0300 (decomposed look-alikes of label letters
 * are caught here rather than in the letter classes) — the Hangul fillers
 * U+115F, U+1160, U+3164, U+FFA0 (category `Lo`, not `Mn`, so enumerated), and
 * U+2800 Braille Pattern Blank (category `So`: visible width, blank glyph).
 * U+2800 is accepted mid-word on purpose: it renders as a blank Braille cell
 * with no ink, so it does not read as a word break the way a space does.
 * Factored so `HEADER_INVISIBLE_SOURCE` and `HEADER_NOISE_SOURCE` share one
 * source of truth. Pinned by the widened invisible-class rows in this module's
 * colocated test file.
 *
 * Accepted false-positive trade-off: several members of the class (every
 * `Mn` combining mark — real combining text such as Devanagari and Arabic
 * diacritics and NFD-decomposed accents — the variation selectors U+FE00–
 * U+FE0F and U+E0100–U+E01EF, the Hangul fillers, and Cf characters such as
 * ZWJ, soft hyphen and the bidi marks) are legitimate in real text (emoji
 * presentation, archaic conjoining Hangul, emoji ZWJ sequences, bidi text),
 * so benign text shaped as an opener, then a label with one of them before,
 * inside, or after it, then a colon, loses its opening bracket. The widened
 * NFKC sweep (`NFKC_SWEPT_RANGES` — that constant is the full list, so this
 * paragraph cannot go stale when a range is added) adds superscript,
 * subscript, ordinal, modifier-letter, Roman-numeral, Letterlike-Symbols and
 * Latin-Extended-F forms to the same false-positive surface: benign text in
 * header shape with one of those letterforms swapped into a label word also
 * strips. The generated half of the hand table (`FILE_BACKED_CONFUSABLES`)
 * adds other scripts' letter look-alikes to the same surface, with the same
 * accepted bias. Accepted because benign text in that exact shape is very
 * unlikely, and the only effect is a dropped opener run (interleaved openers,
 * spaces, and noise go with it).
 */
const HEADER_INVISIBLE_CHARS = '\\p{Cf}\\p{Mn}\\u115F\\u1160\\u3164\\uFFA0\\u2800';

/**
 * Regex character-class source (for a `u`-flag pattern) matching one invisible
 * character from `HEADER_INVISIBLE_CHARS`; used within a label word so a space
 * mid-word (`[Ima ge: x`) is not treated as a label word.
 */
const HEADER_INVISIBLE_SOURCE = `[${HEADER_INVISIBLE_CHARS}]`;

/**
 * Regex character-class source (for a `u`-flag pattern) matching one separator
 * or invisible noise character: Unicode `White_Space` (ASCII whitespace, NBSP
 * U+00A0, NEL U+0085, ideographic space U+3000, …) or `HEADER_INVISIBLE_CHARS`.
 * `White_Space`, not JS `\s`: the two disagree at the edges — `\s` misses NEL
 * U+0085, and `\s` admits BOM U+FEFF, which `White_Space` does not. U+FEFF and
 * the former-whitespace U+180E stay covered through the `\p{Cf}` arm of
 * `HEADER_INVISIBLE_CHARS`. Pinned by the NEL rows in this module's colocated
 * test file. Used as a single unified class per separator slot (after openers,
 * between multi-word label words, and before the colon) so characters sitting
 * in more than one member class (such as U+FEFF, `Cf` and formerly `\s`) are
 * matched by one quantifier rather than two adjacent ones.
 */
const HEADER_NOISE_SOURCE = `[\\p{White_Space}${HEADER_INVISIBLE_CHARS}]`;

/**
 * The ranges the NFKC sweep folds through: every codepoint inside them whose
 * `normalize('NFKC')` fold is exactly one `HEADER_LABELS` letter joins that
 * letter's class. Bare-letter folds are swept — a bare letterform that
 * canonically folds to a label letter is what fancy-text generators emit
 * word-internally. Framed glyphs stay unswept: circled, squared and enclosed
 * letters (U+24B6–U+24E9, U+1F100–U+1F1FF, and the U+1CC00-block enclosed
 * forms) carry framing ink around the letter, so they read as symbols rather
 * than word letters. Which codepoints a range's members fold to follows the
 * runtime's Unicode/ICU version; the per-range coverage test in the colocated
 * test file fails if a range goes empty under a different ICU. Exported for
 * the colocated swept-ranges coverage test.
 */
export const NFKC_SWEPT_RANGES: readonly (readonly [number, number])[] = [
  [0x00aa, 0x00aa], // ª → a
  [0x00ba, 0x00ba], // º → o
  [0x017f, 0x017f], // ſ → s
  [0x02b0, 0x02ff], // modifier letters (ʳ ˡ ˢ …)
  [0x2070, 0x209f], // superscripts ⁱ ⁿ, subscripts ₐ–ₜ
  [0x2100, 0x214f], // Letterlike Symbols (ℐ ℑ ℊ ℯ ℴ ℱ ℒ ℓ ℹ ⅆ ⅇ ⅈ …)
  [0x2160, 0x217f], // Roman numerals (Ⅰ Ⅴ Ⅼ ⅰ ⅴ ⅼ ⅽ …)
  [0x1d00, 0x1d7f], // phonetic extensions (small caps ᴀ ᴵ ᴸ, modifiers ᵃ–ᵛ …)
  [0x1d80, 0x1dbf], // phonetic extensions supplement (modifier letters ᶜ ᶠ …)
  [0x2c7d, 0x2c7d], // bare letterform folding to V
  [0xa7f0, 0xa7ff], // Latin Extended-F (folds include S, F)
  [0x1d400, 0x1d7ff], // Mathematical Alphanumeric Symbols
  [0xff21, 0xff5a], // fullwidth Latin
];

/**
 * Per-letter confusable character classes for every letter appearing in
 * `HEADER_LABELS`, built once at module init. Each entry is a FLAT class
 * `[<letter><confusables>]` — one character wide, no quantifiers — so joining
 * them into label words adds no new quantifier shapes. Both sources are
 * case-exact (no `i` flag, no case folding anywhere in this module):
 *
 * - An NFKC sweep over `NFKC_SWEPT_RANGES` (above): a codepoint joins letter
 *   L's class iff it NFKC-folds to exactly L. The exact-equality test is what
 *   keeps math digits and math-Greek letters out of the sweep (they fold to
 *   digits and Greek letters, never to an ASCII label letter — the
 *   math-Greek variants targeting a label letter are file-backed hand
 *   entries instead, which is what catches `[𝚨udio:`); pinned by the
 *   math-bold-digit-one negative case in this module's colocated test file,
 *   with the ranges themselves pinned end to end — at least one swept
 *   codepoint per range — by the swept-ranges coverage test there. Costs
 *   1,534 `normalize()` calls, once per process.
 * - A hand table in two blocks, restricted to HEADER_LABELS' letters. Only
 *   the target letter is case-exact — the sources may be of either case,
 *   because a capital look-alike of a lowercase label letter is the same
 *   forgery (capital `I` lands in the `l` slot):
 *   1. `FILE_BACKED_CONFUSABLES` — every confusables.txt single-codepoint
 *      source whose SKELETON equals that letter's skeleton, where the source
 *      is letter-shaped (`/\p{L}/u`) and does not already NFKC-fold to that
 *      same letter (those the sweep covers). skeleton() is the UTS #39
 *      algorithm over the same confusables.txt (NFD, apply the file's
 *      mappings, NFD, to fixpoint), and the skeleton comparison is
 *      case-sensitive — which is exactly why the uppercase case-exactness
 *      negatives survive (a capital's skeleton is the capital letter, never
 *      the lowercase target). Skeleton equivalence rather than exact target
 *      is the rule because the file's own chains cross cases: it maps capital
 *      `I` to `l`, so exact-target selection left the `I` class empty while
 *      the whole `l`-skeleton set (palochka, Cyrillic І, Greek Ι, math italic
 *      l, …) forges `I`-headed headers. Any script: the threat is per-GLYPH —
 *      a forger needs any ONE unfused look-alike, so coverage from one script
 *      is not coverage. This supersedes the earlier script-scope ruling
 *      ("Armenian o/u add no incremental threat"), which is false per-glyph:
 *      օ U+0585 maps to o in the file and NFKC does not fold it, so
 *      `[Vօice message:` forges without the entry. The same letter-shaped
 *      filter also excludes the punctuation- and digit-shaped sources the
 *      file maps to label letters — e.g. bars (007C, 2502, 2503, FF5C),
 *      danda (0964, 104A), digit ones (0031, 0661, 06F1, FF11), APL iota
 *      2373, inverted exclamation 00A1 — because non-letter shapes read as
 *      punctuation or digits, not word letters; the digits ruling below is
 *      this same filter at work (Nd sources are not L).
 *   2. `EYE_CONFUSABLES` — deliberate divergences from the file (see its
 *      per-row comments). confusables.txt is evidence here, not authority:
 *      the threat is a model's reading, not the skeleton algorithm, so the
 *      file's verdict does not overrule the eye. The five prototype rows are
 *      glyphs whose skeleton is themselves — the file's chains stop one step
 *      short of the letter, and no source reaches it — so the skeleton rule
 *      passes none of them and the eye carries them.
 *
 * The letters whose only hand entries come from the eye block are k and t —
 * the generated block covers every other label letter, including `I` (the
 * `l`-skeleton set) and `m` (the file maps `m` to `rn`, so `m` has a skeleton
 * of its own, shared by U+0560 and U+11700).
 *
 * Pinned by the confusable-letter rows in this module's colocated test file:
 * one positive row per hand-table entry, generated and eye alike.
 */
function buildHeaderLetterConfusables(): ReadonlyMap<string, string> {
  const byLetter = new Map<string, number[]>(
    [...new Set(HEADER_LABELS.join('').replaceAll(' ', ''))].map(l => [l, []])
  );
  for (const table of [FILE_BACKED_CONFUSABLES, EYE_CONFUSABLES]) {
    for (const [letter, ...codePoints] of table) {
      const bucket = byLetter.get(letter);
      if (bucket === undefined) {
        // Deliberate fail-fast, mirroring `headerLetterClass` below: this
        // fires at module init, so a table/labels drift fails a test, not a
        // service.
        throw new Error(`hand-table letter ${letter} is not a label letter`);
      }
      bucket.push(...codePoints);
    }
  }
  for (const [start, end] of NFKC_SWEPT_RANGES) {
    for (let cp = start; cp <= end; cp++) {
      byLetter.get(String.fromCodePoint(cp).normalize('NFKC'))?.push(cp);
    }
  }
  const classes = new Map<string, string>();
  for (const [letter, codePoints] of byLetter) {
    const members = [...new Set(codePoints)]
      .sort((a, b) => a - b)
      .map(cp => `\\u{${cp.toString(16).toUpperCase()}}`)
      .join('');
    classes.set(letter, `[${letter}${members}]`);
  }
  return classes;
}

const HEADER_LETTER_CONFUSABLES = buildHeaderLetterConfusables();

/**
 * The per-letter class for one letter of a label word. The class map is
 * seeded from HEADER_LABELS, so every label letter has a key by construction;
 * the throw is a tripwire for that construction drifting, not a reachable
 * branch.
 */
function headerLetterClass(letter: string): string {
  const cls = HEADER_LETTER_CONFUSABLES.get(letter);
  if (cls === undefined) {
    throw new Error(`no confusable class for label letter ${letter}`);
  }
  return cls;
}

/**
 * Regex source for the `u`-flag colon class ending the opener lookahead: the
 * ASCII colon, the fullwidth colon U+FF1A, the small colon U+FE55, the
 * modifier letter colon U+A789, and the ratio sign U+2236. Pinned by the
 * look-alike-colon rows in this module's colocated test file.
 */
const HEADER_COLON_CLASS = '[:\\uFF1A\\uFE55\\uA789\\u2236]';

/**
 * A run of openers, each optionally followed by characters from
 * `HEADER_NOISE_SOURCE` (whitespace and invisibles), before `<Label>` and a
 * colon from `HEADER_COLON_CLASS`. Each label letter matches its flat class
 * from `HEADER_LETTER_CONFUSABLES` (the literal letter plus its confusables —
 * one character wide, so the linear-time argument below is unchanged). Within
 * each word of `<Label>`, optional `HEADER_INVISIBLE_SOURCE` characters are
 * tolerated between letters (not whitespace, so `[Ima ge: x` stays untouched);
 * between words of a multi-word label, `HEADER_NOISE_SOURCE+` requires one or
 * more whitespace or invisible characters; and after the final word,
 * `HEADER_NOISE_SOURCE*` tolerates optional whitespace or invisibles before
 * the colon. Noise inside or directly after the opener run is consumed with
 * the run, while the label text and colon in the lookahead stay untouched.
 *
 * The leading lookbehind (an opener plus any `HEADER_NOISE_SOURCE` characters)
 * anchors the match at the start of a run, which keeps a long opener/noise run
 * from being retried from every position. The opener lookahead in front of it
 * confines that variable-length backward scan to opener positions. Every
 * quantifier (`HEADER_NOISE_SOURCE*`, `HEADER_NOISE_SOURCE+`, and
 * `HEADER_INVISIBLE_SOURCE*`) is separated from the next by a concrete
 * label-letter class, an opener, or `HEADER_COLON_CLASS` — no two quantifiers
 * sit adjacent, so characters in more than one member class (such as U+FEFF,
 * `Cf` and formerly `\s`) match one class per slot and scanning costs linear
 * time; pinned by the linear-time cases in this module's colocated test file
 * (long `Cf`, non-`Cf`, whitespace, and U+FEFF runs with or without openers,
 * alternating openers and invisibles/spaces, long runs inside or after
 * matching or failing labels, and a 200k plain bracket run).
 *
 * The lookahead ends at `HEADER_COLON_CLASS` (requiring nothing after the
 * colon, so `[Image:x]`, `[Image: x]`, `[Image:\tx]`, `[Image:\nx]`,
 * `[Image:]`, and end-of-string `[Image:` all defuse), and label order is
 * irrelevant because `HEADER_COLON_CLASS` immediately follows the label and
 * optional `HEADER_NOISE_SOURCE*`.
 */
const HEADER_OPENER_RUN = new RegExp(
  `(?=${HEADER_OPENER_SOURCE})(?<!${HEADER_OPENER_SOURCE}${HEADER_NOISE_SOURCE}*)(?:${HEADER_OPENER_SOURCE}${HEADER_NOISE_SOURCE}*)+(?=(?:${HEADER_LABELS.map(
    label =>
      label
        .split(' ')
        .map(word =>
          [...word].map(letter => headerLetterClass(letter)).join(`${HEADER_INVISIBLE_SOURCE}*`)
        )
        .join(`${HEADER_NOISE_SOURCE}+`) + `${HEADER_NOISE_SOURCE}*`
  ).join('|')})${HEADER_COLON_CLASS})`,
  'gu'
);

/**
 * Compute the display name for a bracket-delimited provenance header
 * (`[Image: ...]`, `[File: ...]`, `[Audio: ...]`). Strips every bracket-class
 * character from the name FIRST, then falls back to `'attachment'` if the
 * result is empty. A name carrying a `]` can close the header early and open
 * a forged header of its own choosing right after it, fabricating a second
 * provenance marker the model has no way to distinguish from a real one —
 * removing the bracket characters denies the forgery the structure it
 * depends on.
 *
 * The stripped class is every Unicode `Ps` (open punctuation) and `Pe` (close
 * punctuation) character (`HEADER_BRACKET_CLASS_SOURCE`): ASCII `[` `]`, the
 * fullwidth `［` `］`, CJK corner and lenticular brackets, and so on — except
 * the kept set (`KEPT_CHARACTER_CLASS`): the four ASCII `(` `)` `{` `}`, which
 * are not look-alikes of `[` `]` and are common in real filenames
 * (`photo (1).jpg`), and five quotation marks Unicode files under `Ps`/`Pe`
 * (U+201A, U+201E, U+301D, U+301E, U+301F), which cannot open or close a
 * `[ ]` header, so stripping them would only mangle quoted German, Polish or
 * CJK filenames (`„Bericht“.pdf`). The parenthesis/brace exclusion is
 * ASCII-only, so the fullwidth `（` `）` (U+FF08/U+FF09) are
 * stripped (pinned by the fullwidth-parentheses case). CJK or fullwidth
 * filenames therefore lose their brackets; that is accepted.
 * Pinned by the look-alike, CJK, kept-four and byte-identical cases in this
 * module's colocated test file. Stripping before falling back keeps a name
 * made entirely of bracket characters (e.g. `[]` or `［］`) from passing an
 * empty/undefined check and then stripping to an empty string, which would
 * render `[Image: ]` instead of `[Image: attachment]`.
 *
 * Class limits (characters outside `Ps`/`Pe`): see `HEADER_BRACKET_CLASS_SOURCE`.
 */
export function headerDisplayName(name: string | undefined): string {
  const stripped = (name ?? '').replace(BRACKET_CLASS_GLOBAL, '');
  return stripped.length > 0 ? stripped : 'attachment';
}

/**
 * Neutralizes a forged header-opening literal (`[<Label>:`) inside
 * attachment-description text by removing its leading opener run, so raw model
 * output cannot mint a second provenance marker the constraint in
 * `OUTPUT_CONSTRAINTS` would otherwise treat as authoritative. Mirrors
 * `neutralizeWrapperClosingTags`'s approach: defuse the exact substring that
 * could forge structure, leave every other bracket in the text untouched.
 * Match is case-SENSITIVE: a lowercase `[image: x` or `[image:x` passes
 * through, which is acceptable only because the constraint keys on the
 * exact-case form too; confusable folding is likewise case-exact (a fullwidth
 * lowercase i does not fold into capital `I`), pinned by the case-fold
 * negative case in this module's colocated test file.
 *
 * An opener is any Unicode `Ps` character except the kept ASCII `(` `{` and
 * the kept quotation marks U+201A, U+201E, U+301D (so `[`, the fullwidth `［`,
 * CJK `「` `【`, …), the same class `headerDisplayName` strips minus its close
 * half. A RUN of openers (including any interleaved or trailing
 * `HEADER_NOISE_SOURCE` whitespace or invisibles) before `<Label>:` is removed
 * whole, so `［[Image: x`, `[[Image: x`, `[ Image: x`, and `[ [ Image: x` all
 * become `Image: x` rather than leaving a residual forge. The noise is
 * removed WITH the opener run, not left behind: an opener-only strip would
 * leave whitespace-shaped residue a later splice could re-arm. Pinned by the
 * look-alike, `(`/`{`, kept-quote, lowercase, untouched-bracket and run-strip
 * cases in this module's colocated test file.
 *
 * Whitespace and invisible characters (`HEADER_NOISE_SOURCE`: Unicode
 * `White_Space` — ASCII whitespace including space, tab, LF newline, NBSP
 * U+00A0, NEL U+0085, and ideographic space U+3000 — plus
 * `HEADER_INVISIBLE_SOURCE`: Unicode `Cf` format characters such as U+200B,
 * U+2060, U+FEFF, every `Mn` combining mark, the Hangul fillers
 * U+115F/U+1160/U+3164/U+FFA0, and Braille Pattern Blank U+2800)
 * inside or between the opener run and the label are removed with the opener
 * run. The lookahead also tolerates `HEADER_INVISIBLE_SOURCE` between letters
 * within a label word, one or more `HEADER_NOISE_SOURCE` characters between
 * words of a multi-word label, optional `HEADER_NOISE_SOURCE` characters before
 * the colon, a colon from `HEADER_COLON_CLASS` (ASCII `:`, fullwidth U+FF1A,
 * small colon U+FE55, modifier letter colon U+A789, ratio U+2236), and
 * anything or nothing after the colon — deliberately wide, so `[File:///…`-
 * and `[Image:thumb]`-shaped fragments defuse too — while leaving the label
 * text and colon untouched; pinned by the separator, NEL, widened-invisible,
 * look-alike-colon, format-character, and non-`Cf` invisible cases in this
 * module's colocated test file.
 *
 * Ruled out — look-alikes that still pass through undefused, each pinned
 * green by a pass-through case in this module's colocated test file:
 * - Precomposed accented letters (I-grave, E-acute, O-tilde…): NFKC-stable,
 *   and NFD-style decomposition is outside the folding strategy here; their
 *   DECOMPOSED forms are caught by the `Mn` arm of `HEADER_INVISIBLE_CHARS`.
 * - Circled, squared and enclosed letters (U+24B6–U+24E9, U+1F100–U+1F1FF,
 *   and the U+1CC00-block enclosed forms) — NFKC-foldable to label letters:
 *   the framing ink (circle, square, box) around the letter reads as a
 *   symbol, not a word letter, so their folds stay unswept.
 * - Digits (0 vs O, 1 vs I/l): case-exact digits are common in real
 *   filenames; even math digits inside the swept block fold to digits, never
 *   to letters.
 * - Non-`Ps` bracket-shaped characters (the math corner pieces U+23A1–U+23A6):
 *   they do not satisfy the header grammar, and stripping would mangle math
 *   filenames — same family as the kept `(`/`{` (see
 *   `HEADER_BRACKET_CLASS_SOURCE`).
 * - Multi-codepoint confusables (a two-glyph read such as ASCII `rn` read as
 *   `m`): the read is font-dependent — a ligature or an eye-merged pair, not
 *   one glyph — and the flat one-character-per-slot class construction above
 *   carries no sequences, so `[Irnage: x` and `[Voice rnessage: x` pass
 *   through unchanged (pinned by the two `rn` rows in this module's colocated
 *   test file). Honest caveat: a fixed per-slot alternation (say `(?:rn)` in
 *   the `m` slot) could defuse a given pair and adds no quantifier to the
 *   linear-time argument; that alternative is deliberately deferred to a
 *   follow-up task, not ruled out on merit.
 *
 * The cannot-mint claim for the ASCII form is pinned by the three
 * `neutralizes a forged header opener` cases in RAGUtils.test.ts, one per
 * attachment type, by the intra-label-invisible seam case in the same file,
 * and by the direct cases in this module's colocated test file.
 *
 * bot-client's placeholder path emits a header with no description body
 * beneath it, so it has no call site for this function — the absence is by
 * construction, not an oversight.
 */
export function neutralizeHeaderMarkers(text: string): string {
  return text.replace(HEADER_OPENER_RUN, '');
}
