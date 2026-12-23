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

import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import type { SystemSettings } from '@tzurot/common-types/schemas/api/systemSettings';
import { resolveRecentDaysRecap } from '@tzurot/common-types/utils/characterMemorySwitches';
import { createLogger } from '@tzurot/common-types/utils/logger';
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

const logger = createLogger('voiceArms');

export type VoiceEnrichmentReason =
  | 'omit-flag'
  | 'disabled'
  | 'gate-disabled'
  | 'not-allowlisted'
  | 'no-active-persona'
  | 'fetch-failed'
  | 'not-supplied'
  | 'missing-raw-history'
  | 'no-sibling-characters'
  | 'not-found'
  | 'gated-out'
  | 'empty';

export interface VoiceEnrichmentFieldStatus {
  status: 'included' | 'omitted';
  count?: number;
  reason?: VoiceEnrichmentReason;
}

export interface VoiceEnrichmentStatus {
  characterBlurbs: VoiceEnrichmentFieldStatus;
  recentDaysDigest: VoiceEnrichmentFieldStatus;
  /** True when live ContextStep system-setting gates were explicitly bypassed. */
  ungated?: boolean;
}

export interface VoiceEnrichmentGates {
  rosterBlurbEnabled: boolean;
  recentDaysDigestEnabled: boolean;
  recentDaysDigestForEveryone: boolean;
  recentDaysDigestPersonalities: readonly string[];
  characterMemorySwitches: SystemSettings['characterMemorySwitches'];
}

export type VoiceEnrichmentDataSource = Pick<
  ContextDataSource,
  'getRosterBlurbsByIds' | 'getRecentDaysDigest' | 'getContextEpoch'
>;

export interface FetchVoiceEnrichmentsOptions {
  dataSource: VoiceEnrichmentDataSource;
  historyEntries: StructuredHistoryEntry[];
  personality: Pick<LoadedPersonality, 'id' | 'name'> & { slug?: string };
  /**
   * Character the recap gate decides for (defaults to `personality`). Present
   * but undefined = unknown character, so the recap is not allowed.
   */
  personalityRef?: { id: string; slug: string };
  activePersonaId?: string;
  internalUserId?: string;
  now: Date;
  omitEnrichments?: boolean;
  includeCharacterBlurbs?: boolean;
  includeRecentDaysDigest?: boolean;
  /** Explicit gate snapshot; when omitted and `bypassGates` is false, reads live system settings. */
  enrichmentGates?: VoiceEnrichmentGates;
  /** When true, skips ContextStep system-setting gates (default false). */
  bypassGates?: boolean;
}

export interface FetchVoiceEnrichmentsResult {
  characterBlurbs: Record<string, string> | undefined;
  recentDaysDigest: string | undefined;
  status: VoiceEnrichmentStatus;
}

function resolveEnrichmentGates(explicit?: VoiceEnrichmentGates): VoiceEnrichmentGates {
  if (explicit !== undefined) {
    return explicit;
  }
  return {
    rosterBlurbEnabled: getSystemSetting('rosterBlurbEnabled') === true,
    recentDaysDigestEnabled: getSystemSetting('recentDaysDigestEnabled') === true,
    recentDaysDigestForEveryone: getSystemSetting('recentDaysDigestForEveryone') === true,
    recentDaysDigestPersonalities: getSystemSetting('recentDaysDigestPersonalities'),
    characterMemorySwitches: getSystemSetting('characterMemorySwitches'),
  };
}

function isRecapAllowed(
  options: FetchVoiceEnrichmentsOptions,
  gates: VoiceEnrichmentGates
): boolean {
  if ('personalityRef' in options) {
    const ref = options.personalityRef;
    return ref !== undefined && resolveRecentDaysRecap(ref, gates).enabled;
  }
  const { id, slug } = options.personality;
  if (slug !== undefined) {
    return resolveRecentDaysRecap({ id, slug }, gates).enabled;
  }
  // No known slug: the slug list is withheld; the id-keyed choice and the everyone switch still apply.
  return resolveRecentDaysRecap({ id, slug: '' }, { ...gates, recentDaysDigestPersonalities: [] })
    .enabled;
}

async function fetchCharacterBlurbsEnrichment(
  options: FetchVoiceEnrichmentsOptions,
  gates: VoiceEnrichmentGates | undefined
): Promise<{
  characterBlurbs: Record<string, string> | undefined;
  status: VoiceEnrichmentFieldStatus;
}> {
  if (options.omitEnrichments === true) {
    return { characterBlurbs: undefined, status: { status: 'omitted', reason: 'omit-flag' } };
  }
  if (options.includeCharacterBlurbs === false) {
    return { characterBlurbs: undefined, status: { status: 'omitted', reason: 'disabled' } };
  }
  if (options.bypassGates !== true && gates?.rosterBlurbEnabled !== true) {
    return { characterBlurbs: undefined, status: { status: 'omitted', reason: 'gate-disabled' } };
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
  const ids = characters.map(character => character.personalityId);
  let blurbsMap: Map<string, string>;
  try {
    blurbsMap = await options.dataSource.getRosterBlurbsByIds(ids);
  } catch (err) {
    logger.warn(
      { err, rosterSize: ids.length },
      'Voice enrichment roster-blurb fetch failed; omitting blurbs'
    );
    return { characterBlurbs: undefined, status: { status: 'omitted', reason: 'fetch-failed' } };
  }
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
  options: FetchVoiceEnrichmentsOptions,
  gates: VoiceEnrichmentGates | undefined
): Promise<{ recentDaysDigest: string | undefined; status: VoiceEnrichmentFieldStatus }> {
  if (options.omitEnrichments === true) {
    return { recentDaysDigest: undefined, status: { status: 'omitted', reason: 'omit-flag' } };
  }
  if (options.includeRecentDaysDigest === false) {
    return { recentDaysDigest: undefined, status: { status: 'omitted', reason: 'disabled' } };
  }
  if (options.bypassGates !== true) {
    if (gates?.recentDaysDigestEnabled !== true) {
      return {
        recentDaysDigest: undefined,
        status: { status: 'omitted', reason: 'gate-disabled' },
      };
    }
    if (!isRecapAllowed(options, gates)) {
      return {
        recentDaysDigest: undefined,
        status: { status: 'omitted', reason: 'not-allowlisted' },
      };
    }
  }
  if (options.activePersonaId === undefined || options.activePersonaId.length === 0) {
    return {
      recentDaysDigest: undefined,
      status: { status: 'omitted', reason: 'no-active-persona' },
    };
  }
  try {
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
  } catch (err) {
    logger.warn(
      { err, personalityId: options.personality.id },
      'Voice enrichment recent-days digest fetch failed; omitting digest'
    );
    return { recentDaysDigest: undefined, status: { status: 'omitted', reason: 'fetch-failed' } };
  }
}

/**
 * Fetch production-equivalent `characterBlurbs` and `recentDaysDigest`
 * enrichments for offline eval and prompt-rebuild runs, mirroring ContextStep's
 * system-setting gates, data-source queries, render-gate logic, and per-field
 * fail-soft semantics.
 */
export async function fetchVoiceEnrichments(
  options: FetchVoiceEnrichmentsOptions
): Promise<FetchVoiceEnrichmentsResult> {
  const gates =
    options.bypassGates === true ? undefined : resolveEnrichmentGates(options.enrichmentGates);
  const [blurbsResult, digestResult] = await Promise.all([
    fetchCharacterBlurbsEnrichment(options, gates),
    fetchRecentDaysDigestEnrichment(options, gates),
  ]);
  return {
    characterBlurbs: blurbsResult.characterBlurbs,
    recentDaysDigest: digestResult.recentDaysDigest,
    status: {
      characterBlurbs: blurbsResult.status,
      recentDaysDigest: digestResult.status,
      ...(options.bypassGates === true ? { ungated: true } : {}),
    },
  };
}

function formatFieldStatus(field: VoiceEnrichmentFieldStatus): string {
  if (field.status === 'included') {
    const count = field.count ?? 0;
    return field.reason !== undefined
      ? `included(${count}: ${field.reason})`
      : `included(${count})`;
  }
  return field.reason !== undefined ? `omitted(${field.reason})` : 'omitted';
}

/**
 * Format a `VoiceEnrichmentStatus` for human-readable summaries, surfacing
 * `gate-disabled`, `not-allowlisted`, `fetch-failed`, `omit-flag`, and
 * `ungated` explicitly.
 */
export function formatEnrichmentStatus(status: VoiceEnrichmentStatus): string {
  const summary =
    `characterBlurbs=${formatFieldStatus(status.characterBlurbs)}, ` +
    `recentDaysDigest=${formatFieldStatus(status.recentDaysDigest)}`;
  return status.ungated === true ? `${summary} [ungated]` : summary;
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
