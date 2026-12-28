/**
 * Personality Reference Resolver
 *
 * Rewrites imported mentions `@[username](user:shapes_uuid)` in a personality's
 * static profile fields to the mapped persona's name. Only the imported form is
 * rewritten, and only through the shapes-user-id mapping: text is never matched
 * against accounts by username or by Discord id.
 *
 * Reply text is handled without this class (see replaceImportedMentions in
 * reference/UserReferencePatterns.ts). Resolved personas are text substitutions
 * only and are not injected into the participants list.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  RESOLVABLE_PERSONALITY_FIELDS,
  replaceImportedMentions,
  setPersonalityField,
  USER_REFERENCE_PATTERNS,
} from './reference/UserReferencePatterns.js';
import { batchResolveByShapesUserIds } from './reference/BatchResolvers.js';

const logger = createLogger('UserReferenceResolver');

export class UserReferenceResolver {
  constructor(private prisma: PrismaClient) {}

  /**
   * Rewrite the imported mentions in one profile field text.
   *
   * Issues at most one query, and none when the text holds no mention. A mention
   * whose uuid is unmapped, or whose query fails (the batch helper returns an
   * empty map), keeps the name written in it. Resolved persona ids are added to
   * `resolvedPersonaIds`.
   */
  private async resolveField(text: string, resolvedPersonaIds: Set<string>): Promise<string> {
    const uuids = [...text.matchAll(USER_REFERENCE_PATTERNS.SHAPES_MARKDOWN)].map(m => m[2]);
    if (uuids.length === 0) {
      return text;
    }

    const personas = await batchResolveByShapesUserIds(this.prisma, [...new Set(uuids)]);

    return replaceImportedMentions(text, uuid => {
      const persona = personas.get(uuid);
      if (persona === undefined) {
        return undefined;
      }
      resolvedPersonaIds.add(persona.personaId);
      return persona.personaName;
    });
  }

  /**
   * Resolve imported mentions across all personality text fields
   *
   * Processes all character definition fields (systemPrompt, characterInfo, etc.)
   * in parallel. The input personality is not mutated; a shallow copy with the
   * rewritten fields is returned.
   *
   * @param personality - The personality with text fields to resolve
   * @returns The personality with its profile fields rewritten
   */
  async resolvePersonalityReferences(personality: LoadedPersonality): Promise<LoadedPersonality> {
    // Create a shallow copy to avoid mutating the original
    const resolvedPersonality = { ...personality };

    const resolvedPersonaIds = new Set<string>();

    // Process all fields in parallel for performance
    // Use Promise.allSettled for resilience - if one field fails, others still resolve
    const processingPromises = RESOLVABLE_PERSONALITY_FIELDS.map(async key => {
      const originalText = personality[key];

      // Skip if field is undefined, null, or not a string
      if (originalText === undefined || originalText === null || typeof originalText !== 'string') {
        return { key, processedText: undefined };
      }

      // Skip empty strings
      if (originalText.length === 0) {
        return { key, processedText: undefined };
      }

      const processedText = await this.resolveField(originalText, resolvedPersonaIds);

      return { key, processedText };
    });

    const results = await Promise.allSettled(processingPromises);

    // Track failed fields for aggregated error logging
    const failedFields: string[] = [];

    // Process results
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const fieldName = RESOLVABLE_PERSONALITY_FIELDS[i];

      if (result.status === 'rejected') {
        failedFields.push(fieldName);
        logger.warn(
          { field: fieldName, err: result.reason, personalityId: personality.id },
          'Failed to resolve user references in personality field'
        );
        continue;
      }

      const value = result.value;
      if (value.processedText === undefined) {
        continue;
      }

      // Update the field on the resolved personality
      setPersonalityField(resolvedPersonality, value.key, value.processedText);
    }

    // Log aggregated error summary if any fields failed
    if (failedFields.length > 0) {
      logger.error(
        { failedFields, failedCount: failedFields.length, personalityId: personality.id },
        'Some personality fields failed to resolve user references'
      );
    }

    if (resolvedPersonaIds.size > 0) {
      logger.info(
        {
          personalityId: personality.id,
          count: resolvedPersonaIds.size,
          personaIds: Array.from(resolvedPersonaIds),
        },
        'Resolved user references across personality fields'
      );
    }

    return resolvedPersonality;
  }
}
