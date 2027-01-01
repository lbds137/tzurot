/**
 * Voice Anchor Formatter
 *
 * Formats the `<voice_anchor>` V-tier block: a restatement of the character's
 * card register (traits / tone / conversational examples) nearest the
 * generation point. It renders LAST in the volatile prefix, right before the
 * live user turn.
 *
 * The duplication with the system prompt's copies of these same fields
 * (`PersonalityFieldsFormatter`) is deliberate — the V tier is uncached every
 * turn, so re-stating the register here is cache-neutral, and proximity to
 * the generation point counters voice drift accumulated over a long chat_log.
 */

import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { escapeXmlContent } from '@tzurot/common-types/utils/promptSanitizer';
import {
  PERSONALITY_FIELDS,
  formatField,
  resolveDisplayName,
} from './PersonalityFieldsFormatter.js';

/** The three fields re-stated in the voice anchor, in card order. */
const VOICE_ANCHOR_FIELD_KEYS = [
  'personalityTraits',
  'personalityTone',
  'conversationalExamples',
] as const;

/**
 * Lead-in sentence for the `<voice_anchor>` block. Takes the ALREADY-ESCAPED
 * display name — {@link formatVoiceAnchor} escapes it once and passes it in here.
 */
export function voiceAnchorLeadIn(name: string): string {
  return `This is who ${name} is right now. It outranks every earlier turn above it.`;
}

/**
 * Pointer sentence closing the `<voice_anchor>` block. The drift rule itself
 * lives in the shared prompt row's Voice Fidelity directive (data, not code);
 * this note names that directive so the rule is re-encountered next to the
 * generation point without being restated here.
 */
export function voiceAnchorFidelityPointer(): string {
  return 'Match the register and energy these fields describe. Voice Fidelity decides what carries over from past replies.';
}

/**
 * Format the `<voice_anchor>` block, or `''` when none of the three fields
 * (traits/tone/conversational examples) render. Individually empty/absent
 * fields are omitted (no empty tags).
 */
export function formatVoiceAnchor(personality: LoadedPersonality): string {
  const fields = PERSONALITY_FIELDS.filter(field =>
    VOICE_ANCHOR_FIELD_KEYS.some(key => key === field.key)
  )
    .map(field => formatField(personality, field))
    .filter((rendered): rendered is string => rendered !== null);

  if (fields.length === 0) {
    return '';
  }

  const name = escapeXmlContent(resolveDisplayName(personality));

  return [
    '<voice_anchor>',
    voiceAnchorLeadIn(name),
    ...fields,
    voiceAnchorFidelityPointer(),
    '</voice_anchor>',
  ].join('\n');
}
