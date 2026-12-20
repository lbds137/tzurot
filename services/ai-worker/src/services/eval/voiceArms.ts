/**
 * Voice-consistency harness arms — competing prompt assemblies over ONE frozen
 * probe input bundle (the paired-design guarantee: only arrangement differs).
 *
 *   A  — frozen pre-restructure assembly (legacyPromptAssembly.ts)
 *   B  — current production PromptBuilder (S0/S1/H system + volatile prefix)
 *   B2 — byte-identical to B; generated twice so B-vs-B2 pairs measure the
 *        judge's false-preference floor on temperature sampling alone
 *   C  — the pre-decided remedy: B with OUTPUT_CONSTRAINTS moved to the
 *        recency tail (built ONLY if A-vs-B fails the gate)
 *
 * Arm C is a string transform on B's system output rather than a re-derived
 * assembly: it moves the known OUTPUT_CONSTRAINTS constant from the S0 prefix
 * to the tail and hard-errors if B's shape ever stops matching — so C cannot
 * silently drift from production B.
 */

import { PromptBuilder } from '../PromptBuilder.js';
import { activeSpeakerPronouns } from '../ContentBudgetManager.js';
import { PLATFORM_CONSTRAINTS, OUTPUT_CONSTRAINTS } from '../prompt/HardcodedConstraints.js';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';
import { extractCharacterParticipants } from '../../jobs/utils/participantUtils.js';
import type { ContextDataSource } from '../context/types.js';
import { selectRenderableDigestText } from '../recentDaysDigest/recentDaysDigestRenderGate.js';
import type {
  MemoryDocument,
  ConversationContext,
  ParticipantInfo,
  FactForPrompt,
} from '../ConversationalRAGTypes.js';
import { legacyBuildSystemPrompt, legacyBuildHumanMessage } from './legacyPromptAssembly.js';

export type ArmId = 'A' | 'B' | 'B2' | 'C';
export const ARM_IDS: readonly ArmId[] = ['A', 'B', 'B2', 'C'] as const;

export interface VoiceEnrichmentFieldStatus {
  status: 'included' | 'omitted';
  count?: number;
  reason?: string;
}

export interface VoiceEnrichmentStatus {
  characterBlurbs: VoiceEnrichmentFieldStatus;
  recentDaysDigest: VoiceEnrichmentFieldStatus;
}

export type VoiceEnrichmentDataSource = Pick<
  ContextDataSource,
  'getRosterBlurbsByIds' | 'getRecentDaysDigest' | 'getContextEpoch'
>;

export interface FetchVoiceEnrichmentsOptions {
  dataSource: VoiceEnrichmentDataSource;
  historyEntries: StructuredHistoryEntry[];
  personality: Pick<LoadedPersonality, 'id' | 'name' | 'slug'>;
  activePersonaId?: string;
  internalUserId?: string;
  now: Date;
  includeCharacterBlurbs?: boolean;
  includeRecentDaysDigest?: boolean;
}

export interface FetchVoiceEnrichmentsResult {
  characterBlurbs: Record<string, string> | undefined;
  recentDaysDigest: string | undefined;
  status: VoiceEnrichmentStatus;
}

async function fetchCharacterBlurbsEnrichment(options: FetchVoiceEnrichmentsOptions): Promise<{
  characterBlurbs: Record<string, string> | undefined;
  status: VoiceEnrichmentFieldStatus;
}> {
  if (options.includeCharacterBlurbs === false) {
    return { characterBlurbs: undefined, status: { status: 'omitted', reason: 'disabled' } };
  }
  const characters = extractCharacterParticipants(
    options.historyEntries,
    options.personality.name,
    options.personality.id
  );
  if (characters.length === 0) {
    return {
      characterBlurbs: undefined,
      status: { status: 'included', count: 0, reason: 'no-sibling-characters' },
    };
  }
  const blurbsMap = await options.dataSource.getRosterBlurbsByIds(
    characters.map(character => character.personalityId)
  );
  const blurbs: Record<string, string> = {};
  for (const [id, text] of blurbsMap.entries()) {
    if (text.length > 0) {
      blurbs[id] = text;
    }
  }
  const count = Object.keys(blurbs).length;
  return {
    characterBlurbs: count > 0 ? blurbs : undefined,
    status: { status: 'included', count },
  };
}

async function fetchRecentDaysDigestEnrichment(
  options: FetchVoiceEnrichmentsOptions
): Promise<{ recentDaysDigest: string | undefined; status: VoiceEnrichmentFieldStatus }> {
  if (options.includeRecentDaysDigest === false) {
    return { recentDaysDigest: undefined, status: { status: 'omitted', reason: 'disabled' } };
  }
  if (options.activePersonaId === undefined || options.activePersonaId.length === 0) {
    return {
      recentDaysDigest: undefined,
      status: { status: 'omitted', reason: 'no-active-persona' },
    };
  }
  const currentEpoch =
    options.internalUserId !== undefined
      ? await options.dataSource.getContextEpoch(
          options.internalUserId,
          options.personality.id,
          options.activePersonaId
        )
      : undefined;
  const row = await options.dataSource.getRecentDaysDigest(
    options.activePersonaId,
    options.personality.id
  );
  const text = selectRenderableDigestText(row, {
    now: options.now,
    currentEpoch: currentEpoch ?? null,
  });
  if (text !== undefined) {
    return { recentDaysDigest: text, status: { status: 'included', count: 1 } };
  }
  return {
    recentDaysDigest: undefined,
    status: { status: 'included', count: 0, reason: row === null ? 'not-found' : 'gated-out' },
  };
}

/**
 * Fetch production-equivalent `characterBlurbs` and `recentDaysDigest`
 * enrichments for offline eval and prompt-rebuild runs, mirroring ContextStep's
 * data-source queries and render-gate logic.
 */
export async function fetchVoiceEnrichments(
  options: FetchVoiceEnrichmentsOptions
): Promise<FetchVoiceEnrichmentsResult> {
  const [blurbsResult, digestResult] = await Promise.all([
    fetchCharacterBlurbsEnrichment(options),
    fetchRecentDaysDigestEnrichment(options),
  ]);
  return {
    characterBlurbs: blurbsResult.characterBlurbs,
    recentDaysDigest: digestResult.recentDaysDigest,
    status: {
      characterBlurbs: blurbsResult.status,
      recentDaysDigest: digestResult.status,
    },
  };
}

/**
 * Summarize whether a caller-supplied `ConversationContext` carries renderable
 * `characterBlurbs` (including the `rawConversationHistory` prerequisite) and
 * `recentDaysDigest`.
 */
export function describeEnrichmentStatus(context: ConversationContext): VoiceEnrichmentStatus {
  let characterBlurbs: VoiceEnrichmentFieldStatus;
  if (context.characterBlurbs === undefined) {
    characterBlurbs = { status: 'omitted', reason: 'not-supplied' };
  } else if (
    context.rawConversationHistory === undefined ||
    context.rawConversationHistory.length === 0
  ) {
    characterBlurbs = { status: 'omitted', count: 0, reason: 'missing-raw-history' };
  } else {
    const count = Object.values(context.characterBlurbs).filter(v => v.length > 0).length;
    characterBlurbs =
      count > 0 ? { status: 'included', count } : { status: 'included', count: 0, reason: 'empty' };
  }

  const recentDaysDigest: VoiceEnrichmentFieldStatus =
    context.recentDaysDigest !== undefined && context.recentDaysDigest.length > 0
      ? { status: 'included', count: 1 }
      : { status: 'omitted', reason: 'not-supplied' };

  return { characterBlurbs, recentDaysDigest };
}

/** One probe's frozen input bundle — shared by every arm. */
export interface ProbeInputs {
  personality: LoadedPersonality;
  context: ConversationContext;
  participantPersonas: Map<string, ParticipantInfo>;
  /** Pre-serialized <message …> XML body — serialized ONCE per probe. */
  serializedHistory: string;
  relevantMemories: MemoryDocument[];
  facts: FactForPrompt[];
  referencedMessagesFormatted?: string;
  /** The trigger turn's text (stored attachment text already inline). */
  userMessage: string;
}

export interface ArmMessages {
  system: string;
  human: string;
}

/** Move OUTPUT_CONSTRAINTS from B's S0 prefix to the recency tail (arm C). */
export function moveOutputConstraintsToTail(systemB: string): string {
  const lead = `${PLATFORM_CONSTRAINTS}\n\n${OUTPUT_CONSTRAINTS}`;
  if (!systemB.startsWith(lead)) {
    throw new Error(
      'Arm C transform: the system message no longer starts with the platform+output S0 pair — production assembly changed; update the remedy transform.'
    );
  }
  return `${PLATFORM_CONSTRAINTS}${systemB.slice(lead.length)}\n\n${OUTPUT_CONSTRAINTS}`;
}

function messageText(content: unknown): string {
  if (typeof content !== 'string') {
    throw new Error('Expected a string message content from PromptBuilder');
  }
  return content;
}

function buildCurrentArm(inputs: ProbeInputs): ArmMessages {
  const builder = new PromptBuilder();
  const system = messageText(
    builder.buildSystemMessage({
      personality: inputs.personality,
      context: inputs.context,
      participantPersonas: inputs.participantPersonas,
      serializedHistory: inputs.serializedHistory,
    }).message.content
  );
  const volatilePrefix = builder.buildVolatilePrefix({
    personality: inputs.personality,
    context: inputs.context,
    referencedMessagesFormatted: inputs.referencedMessagesFormatted,
    facts: inputs.facts,
    relevantMemories: inputs.relevantMemories,
  });
  const human = messageText(
    builder.buildHumanMessage(inputs.userMessage, [], {
      activePersonaName: inputs.context.activePersonaName,
      volatilePrefix,
      activePersonaId: inputs.context.activePersonaId,
      activePersonaPronouns: activeSpeakerPronouns(
        inputs.participantPersonas,
        inputs.context.activePersonaId
      ),
      discordUsername: inputs.context.discordUsername,
      personalityName: inputs.personality.name,
    }).message.content
  );
  return { system, human };
}

function buildLegacyArm(inputs: ProbeInputs): ArmMessages {
  const system = legacyBuildSystemPrompt({
    personality: inputs.personality,
    participantPersonas: inputs.participantPersonas,
    relevantMemories: inputs.relevantMemories,
    facts: inputs.facts,
    context: inputs.context,
    referencedMessagesFormatted: inputs.referencedMessagesFormatted,
    serializedHistory: inputs.serializedHistory,
  });
  // The old shape double-rendered references: system section AND user-turn append.
  const human = legacyBuildHumanMessage(inputs.userMessage, {
    activePersonaName: inputs.context.activePersonaName,
    referencedMessagesDescriptions: inputs.referencedMessagesFormatted,
    activePersonaId: inputs.context.activePersonaId,
    discordUsername: inputs.context.discordUsername,
    personalityName: inputs.personality.name,
  });
  return { system, human };
}

/**
 * Render one arm's (system, human) pair from the shared bundle. Callers pin
 * the clock (fake timers at the probe instant) — both assemblies read
 * `new Date()` for the `<context>` datetime.
 */
export function buildArmMessages(arm: ArmId, inputs: ProbeInputs): ArmMessages {
  switch (arm) {
    case 'A':
      return buildLegacyArm(inputs);
    case 'B':
    case 'B2':
      return buildCurrentArm(inputs);
    case 'C': {
      const current = buildCurrentArm(inputs);
      return { system: moveOutputConstraintsToTail(current.system), human: current.human };
    }
  }
}
