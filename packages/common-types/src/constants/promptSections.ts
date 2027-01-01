/**
 * Sections of the current user message's volatile prefix, and who may read
 * each one in diagnostic views.
 *
 * Every section of that prefix is classified here, and a section's outer tag
 * is its id. `viewer` sections are shown to any viewer of the diagnostic;
 * `owner` sections hold character card fields or memory notes, and are shown
 * only to viewers allowed to see the character's internals.
 */

/** Audience of each volatile-prefix section, keyed by section id. */
export const VOLATILE_SECTION_AUDIENCE = {
  /** Current datetime and channel echo */
  context: 'viewer',
  /** Distilled facts about the speaker */
  facts: 'viewer',
  /** Recent-days digest */
  recent_days: 'viewer',
  /** Retrieved memory notes */
  memory_archive: 'owner',
  /** Replied-to and linked messages */
  contextual_references: 'viewer',
  /** Captions for this window's custom emoji */
  emoji_legend: 'viewer',
  /** Restatement of the character's card register */
  voice_anchor: 'owner',
} as const;

/**
 * Outer tags that may follow the volatile prefix and hold the speaker's own
 * turn. Diagnostic views stop walking the prefix at one of these.
 */
export const VIEWER_TURN_WRAPPER_TAGS = [
  /** Speaker identification ahead of the user's text */
  'from',
  /** Embeds of the triggering message */
  'embeds',
] as const;

/** Id (and outer tag) of one volatile-prefix section. */
export type VolatileSectionId = keyof typeof VOLATILE_SECTION_AUDIENCE;

/** Tags of the sections hidden from viewers who cannot see the card (any audience but `viewer`). */
export const OWNER_ONLY_SECTION_TAGS: readonly VolatileSectionId[] = (
  Object.keys(VOLATILE_SECTION_AUDIENCE) as VolatileSectionId[]
).filter(id => VOLATILE_SECTION_AUDIENCE[id] !== 'viewer');
