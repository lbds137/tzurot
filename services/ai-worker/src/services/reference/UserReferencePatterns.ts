/**
 * UserReferencePatterns - Constants, regex patterns, and types for user reference resolution.
 *
 * Defines the one reference format that is rewritten: the imported form
 * @[username](user:shapes_uuid). Text is never matched against accounts by
 * username or by Discord id.
 *
 * Extracted from UserReferenceResolver to reduce file size.
 */

import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';

/**
 * Personality text fields that may contain user references and should be resolved.
 * These are the character definition fields that could have shapes.inc format mentions.
 */
export const RESOLVABLE_PERSONALITY_FIELDS: (keyof LoadedPersonality)[] = [
  'systemPrompt',
  'characterInfo',
  'personalityTraits',
  'personalityTone',
  'personalityAge',
  'personalityAppearance',
  'personalityLikes',
  'personalityDislikes',
  'conversationalGoals',
  'conversationalExamples',
];

/**
 * Type-safe helper to set a personality field value.
 * Isolates the type assertion needed for dynamic key access.
 */
export function setPersonalityField(
  personality: LoadedPersonality,
  key: keyof LoadedPersonality,
  value: string
): void {
  // Cast to Record for dynamic key assignment - safe since key is keyof LoadedPersonality
  (personality as Record<string, unknown>)[key] = value;
}

/**
 * Resolved persona info for a user reference
 */
export interface ResolvedPersona {
  /** Persona UUID */
  personaId: string;
  /** Display name (preferredName or name) */
  personaName: string;
  /** User's preferred name (may be null if not set) */
  preferredName: string | null;
  /** User's pronouns (may be null if not set) */
  pronouns: string | null;
  /** Persona content/description for participants section */
  content: string;
}

/**
 * Regex patterns for user reference formats
 */
export const USER_REFERENCE_PATTERNS = {
  // @[username](user:uuid) - Shapes.inc markdown format
  // Captures: [1] = username as written, [2] = shapes_user_id (UUID, any case)
  SHAPES_MARKDOWN: /@\[([^\]]+)\]\(user:([a-f0-9-]{36})\)/gi,
};

/**
 * Rewrite each imported mention `@[name](user:uuid)` to a plain name.
 *
 * The name written in the mention is used unless `nameFor` returns a name for
 * the uuid. The replacer is a function, so a returned name is inserted
 * literally (a name containing `$&` or `$1` is not interpreted).
 *
 * Pure: no database access. Text that is not an imported mention, including
 * `@username`, `<@discord_id>` and e-mail addresses, is left unchanged.
 */
export function replaceImportedMentions(
  text: string,
  nameFor?: (shapesUserId: string) => string | undefined
): string {
  return text.replace(
    USER_REFERENCE_PATTERNS.SHAPES_MARKDOWN,
    (_fullMatch: string, writtenName: string, shapesUserId: string) =>
      nameFor?.(shapesUserId) ?? writtenName
  );
}
