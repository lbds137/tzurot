/**
 * Pure prompt-reconstruction engine for `prompt:replay rebuild`.
 *
 * Rebuilds a turn's assembled messages from hydrated DB/history inputs using
 * either the working tree's prompt-assembly modules or modules dynamically
 * loaded from a detached `--ref` worktree (`loadPromptAssemblyModulesFromRoot`).
 * Supports both real-message mode (`realMessagesEnabled: true`, multi-message)
 * and legacy single-container mode (`realMessagesEnabled: false`, 2 messages
 * with `<chat_log>` in the system prompt).
 */

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BaseMessage } from '@langchain/core/messages';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { StructuredHistoryEntry } from '../../jobs/utils/conversationTypes.js';
import { contentToText } from '../../utils/baseMessageContent.js';
import { PromptBuilder } from '../PromptBuilder.js';
import { activeSpeakerPronouns } from '../ContentBudgetManager.js';
import { ContextWindowManager } from '../context/ContextWindowManager.js';
import {
  buildShippedHistoryMessages,
  computeHeaderIdTags,
} from '../context/shippedHistoryMessages.js';
import type { SectionDescription } from '../prompt/sections.js';
import type {
  ConversationContext,
  FactForPrompt,
  MemoryDocument,
  ParticipantInfo,
} from '../ConversationalRAGTypes.js';
import { describeEnrichmentStatus, type VoiceEnrichmentStatus } from './voiceArms.js';

const DEFAULT_HISTORY_BUDGET_TOKENS = 30_000;

export interface PromptAssemblyModules {
  PromptBuilder: typeof PromptBuilder;
  ContextWindowManager: typeof ContextWindowManager;
  computeHeaderIdTags: typeof computeHeaderIdTags;
  buildShippedHistoryMessages: typeof buildShippedHistoryMessages;
  activeSpeakerPronouns: typeof activeSpeakerPronouns;
}

export interface RebuiltMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface RebuildTurnInput {
  personality: LoadedPersonality;
  context: ConversationContext;
  participantPersonas: Map<string, ParticipantInfo>;
  rawHistory: StructuredHistoryEntry[];
  relevantMemories: MemoryDocument[];
  facts: FactForPrompt[];
  referencedMessagesFormatted?: string;
  userMessage: string;
  createdAt: Date;
  realMessagesEnabled: boolean;
  headerSpoofNeutralizeEnabled?: boolean;
  crossChannelXml?: string;
  historyBudgetTokens?: number;
  enrichmentStatus?: VoiceEnrichmentStatus;
}

export interface RebuiltTurnResult {
  messages: RebuiltMessage[];
  systemPromptSections: SectionDescription[];
  totalTokenEstimate: number;
  realMessagesEnabled: boolean;
  enrichmentStatus: VoiceEnrichmentStatus;
}

/**
 * Synchronously pin `globalThis.Date` (`new Date()`, `Date()`, `Date.now()`)
 * to `fixedDate` while forwarding parameterized `new Date(...args)`,
 * `Date.UTC`, and `Date.parse`. Always restores `globalThis.Date` in `finally`.
 */
export function withPinnedDate<T>(fixedDate: Date, fn: () => T): T {
  const RealDate = globalThis.Date;
  const fixedMs = fixedDate.getTime();
  const PinnedDate = new Proxy(RealDate, {
    construct(target, args: unknown[], newTarget): object {
      if (args.length === 0) {
        return Reflect.construct(target, [fixedMs], newTarget) as object;
      }
      return Reflect.construct(target, args, newTarget) as object;
    },
    apply() {
      return new RealDate(fixedMs).toString();
    },
    get(target, prop, receiver) {
      if (prop === 'now') {
        return () => fixedMs;
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });

  globalThis.Date = PinnedDate;
  try {
    return fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

export function defaultPromptAssemblyModules(): PromptAssemblyModules {
  return {
    PromptBuilder,
    ContextWindowManager,
    computeHeaderIdTags,
    buildShippedHistoryMessages,
    activeSpeakerPronouns,
  };
}

/**
 * Dynamically load prompt-assembly modules from an external `services/ai-worker`
 * directory (used by `prompt:replay rebuild --ref`).
 */
export async function loadPromptAssemblyModulesFromRoot(
  aiWorkerRoot: string
): Promise<PromptAssemblyModules> {
  const servicesDir = join(aiWorkerRoot, 'src', 'services');
  const [promptBuilderMod, windowManagerMod, shippedHistoryMod, budgetManagerMod] =
    await Promise.all([
      import(pathToFileURL(join(servicesDir, 'PromptBuilder.ts')).href) as Promise<{
        PromptBuilder: typeof PromptBuilder;
      }>,
      import(
        pathToFileURL(join(servicesDir, 'context', 'ContextWindowManager.ts')).href
      ) as Promise<{
        ContextWindowManager: typeof ContextWindowManager;
      }>,
      import(
        pathToFileURL(join(servicesDir, 'context', 'shippedHistoryMessages.ts')).href
      ) as Promise<{
        computeHeaderIdTags: typeof computeHeaderIdTags;
        buildShippedHistoryMessages: typeof buildShippedHistoryMessages;
      }>,
      import(pathToFileURL(join(servicesDir, 'ContentBudgetManager.ts')).href) as Promise<{
        activeSpeakerPronouns: typeof activeSpeakerPronouns;
      }>,
    ]);

  return {
    PromptBuilder: promptBuilderMod.PromptBuilder,
    ContextWindowManager: windowManagerMod.ContextWindowManager,
    computeHeaderIdTags: shippedHistoryMod.computeHeaderIdTags,
    buildShippedHistoryMessages: shippedHistoryMod.buildShippedHistoryMessages,
    activeSpeakerPronouns: budgetManagerMod.activeSpeakerPronouns,
  };
}

function flattenBaseMessage(message: BaseMessage): RebuiltMessage {
  const type = message.getType();
  let role: RebuiltMessage['role'];
  if (type === 'system') {
    role = 'system';
  } else if (type === 'ai') {
    role = 'assistant';
  } else {
    role = 'user';
  }
  return { role, content: contentToText(message.content) };
}

/**
 * Infer `realMessagesEnabled` for a turn:
 * - >2 exact messages → `true` (real-message history turns)
 * - 2 exact messages with `<chat_log>` in the system message → `false`
 * - otherwise falls back to `settingDefault ?? false`
 */
export function inferRealMessagesMode(
  exactMessages?: { role: string; content: string }[],
  settingDefault?: boolean
): boolean {
  if (exactMessages !== undefined && exactMessages.length > 2) {
    return true;
  }
  if (exactMessages?.length === 2 && (exactMessages[0]?.content.includes('<chat_log>') ?? false)) {
    return false;
  }
  return settingDefault ?? false;
}

/**
 * Rebuild a turn's complete provider message array and section map from
 * hydrated inputs under a pinned turn clock.
 */
export function rebuildTurnPrompt(
  input: RebuildTurnInput,
  modules: PromptAssemblyModules = defaultPromptAssemblyModules()
): RebuiltTurnResult {
  const contextWithHistory: ConversationContext =
    input.context.rawConversationHistory !== undefined
      ? input.context
      : { ...input.context, rawConversationHistory: input.rawHistory };

  const historyBudgetTokens = input.historyBudgetTokens ?? DEFAULT_HISTORY_BUDGET_TOKENS;
  const headerSpoofNeutralizeEnabled = input.headerSpoofNeutralizeEnabled ?? false;

  const builder = new modules.PromptBuilder();
  const windowManager = new modules.ContextWindowManager();

  const headerIdTags = modules.computeHeaderIdTags({
    participants: [...input.participantPersonas.values()],
    rawConversationHistory: contextWithHistory.rawConversationHistory,
    responderName: input.personality.name,
    responderPersonalityId: input.personality.id,
    realMessagesEnabled: input.realMessagesEnabled,
  });

  const selected = windowManager.selectAndSerializeHistory(
    input.rawHistory,
    { name: input.personality.name, id: input.personality.id },
    historyBudgetTokens,
    {
      realMessagesEnabled: input.realMessagesEnabled,
      headerSpoofNeutralizeEnabled,
      headerIdTags,
      timezone: contextWithHistory.userTimezone,
      crossChannelGroups: contextWithHistory.crossChannelHistory,
      currentEnvironment: contextWithHistory.environment,
    }
  );

  const built = withPinnedDate(input.createdAt, () => {
    const { message: systemMessage, sections } = builder.buildSystemMessage({
      personality: input.personality,
      context: contextWithHistory,
      participantPersonas: input.participantPersonas,
      serializedHistory: input.realMessagesEnabled ? '' : selected.serializedHistory,
      realMessagesEnabled: input.realMessagesEnabled,
    });
    const volatilePrefix = builder.buildVolatilePrefix({
      personality: input.personality,
      context: contextWithHistory,
      referencedMessagesFormatted: input.referencedMessagesFormatted,
      facts: input.facts,
      relevantMemories: input.relevantMemories,
    });
    const { message: currentMessage } = builder.buildHumanMessage(input.userMessage, [], {
      activePersonaName: contextWithHistory.activePersonaName,
      volatilePrefix,
      activePersonaId: contextWithHistory.activePersonaId,
      activePersonaPronouns: modules.activeSpeakerPronouns(
        input.participantPersonas,
        contextWithHistory.activePersonaId
      ),
      discordUsername: contextWithHistory.discordUsername,
      personalityName: input.personality.name,
    });

    const rawMessages: BaseMessage[] = input.realMessagesEnabled
      ? (() => {
          const { historyMessages, crossChannelMessage } = modules.buildShippedHistoryMessages({
            selectedEntries: selected.selectedEntries,
            crossChannelXml: input.crossChannelXml ?? selected.crossChannelXml,
            responderName: input.personality.name,
            responderPersonalityId: input.personality.id,
            realMessagesEnabled: true,
            headerSpoofNeutralizeEnabled,
            headerIdTags,
            telemetry: {
              channelId: contextWithHistory.channelId,
              requestId: contextWithHistory.requestId,
            },
            timezone: contextWithHistory.userTimezone,
          });
          return [
            systemMessage,
            ...(crossChannelMessage !== undefined ? [crossChannelMessage] : []),
            ...historyMessages,
            currentMessage,
          ];
        })()
      : [systemMessage, currentMessage];

    return { rawMessages, sections };
  });

  const messages = built.rawMessages.map(flattenBaseMessage);
  const totalTokenEstimate = messages.reduce(
    (sum, message) => sum + builder.countTokens(message.content),
    0
  );
  const enrichmentStatus = input.enrichmentStatus ?? describeEnrichmentStatus(contextWithHistory);

  return {
    messages,
    systemPromptSections: built.sections,
    totalTokenEstimate,
    realMessagesEnabled: input.realMessagesEnabled,
    enrichmentStatus,
  };
}
