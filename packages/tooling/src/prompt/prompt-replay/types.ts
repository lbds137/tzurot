/**
 * Shared types for the `prompt:replay` command family (TASK-1772):
 * replay saved diagnostic-log turns EXACTLY as logged (`save`) or rebuilt from
 * dev DB history / git refs (`rebuild`), apply file-driven variants, run
 * base+variants on the z.ai plan endpoint, score with pattern counts + a blind
 * order-swapped judge. No deploy, no database write.
 *
 * The saved sample carries conversation-derived payloads and lives ONLY under
 * the gitignored `reports/` tree, mode 0600 — it is never committed and never
 * printed to the console.
 */

/** One message from the logged assembled prompt (`DiagnosticMessage` mirror). */
export interface ReplayMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** One system-prompt section placement (`DiagnosticPromptSection` mirror). */
export interface ReplaySection {
  id: string;
  tier: 'S0' | 'S1' | 'H' | 'V';
  chars: number;
  /** Offset of the section's first char in the system message's content. */
  offset: number;
}

/** The subset of `data.llmConfig` the runner replays. */
export interface ReplayLlmConfig {
  model: string;
  provider: string;
  temperature?: number;
  topP?: number;
  topK?: number;
  maxTokens?: number;
  allParams?: Record<string, unknown>;
}

/** The subset of `data.meta` the judge and reports need. */
export interface ReplayMeta {
  requestId: string;
  personalityId?: string;
  personalityName?: string;
}

/** Per-turn metadata attached by `prompt:replay rebuild` (absent on exact `save` samples). */
export interface RebuildMeta {
  source: 'sample' | 'history';
  ref: string;
  /** Main checkout HEAD SHA providing `@tzurot/*` workspace packages when `--ref` is used. */
  workspacePackagesCommit?: string;
  realMessagesEnabled: boolean;
  embeddingsUsed: boolean;
  enrichments?: Record<string, unknown>;
}

/** File-level metadata attached by `prompt:replay rebuild` (absent on exact `save` samples). */
export interface SampleRebuildMeta {
  source: 'sample' | 'history';
  ref: string;
  /** Main checkout HEAD SHA providing `@tzurot/*` workspace packages when `--ref` is used. */
  workspacePackagesCommit?: string;
  skippedNoTriggerCount?: number;
  droppedNonOwnerCount?: number;
}

/** The parts of a stored diagnostic payload the family reads. */
export interface SavedTurnData {
  assembledPrompt?: {
    messages?: ReplayMessage[];
    systemPromptSections?: ReplaySection[];
    totalTokenEstimate?: number;
  };
  llmConfig?: ReplayLlmConfig;
  meta?: ReplayMeta;
  rebuildMeta?: RebuildMeta;
  [key: string]: unknown;
}

/** One mined diagnostic-log row in the sample file. */
export interface SavedTurn {
  id: string;
  requestId: string;
  createdAt: string;
  personalityId: string | null;
  channelId: string | null;
  guildId: string | null;
  model: string;
  provider: string;
  durationMs: number;
  data: SavedTurnData;
}

/** The sample file written by `prompt:replay save` or `prompt:replay rebuild`. */
export interface SampleFile {
  savedAt: string;
  env: string;
  days: number;
  turns: SavedTurn[];
  rebuildMeta?: SampleRebuildMeta;
}

/** One variant edit (see OPS_CLI_REFERENCE for the file format). */
export type VariantEdit =
  | { kind: 'replace-in-section'; section: string; find: string; replacement: string }
  | { kind: 'replace-section'; section: string; text: string }
  | { kind: 'append-system'; text: string }
  | { kind: 'append-after-history'; text: string }
  | { kind: 'remove-block'; tag: string };

export interface Variant {
  name: string;
  edits: VariantEdit[];
}

/** The variants file consumed by `prompt:replay run`. */
export interface VariantsFile {
  variants: Variant[];
}

export interface CallResult {
  ok: boolean;
  content?: string;
  reasoningChars?: number;
  /** The reasoning trace text, kept alongside its length so the run record can replay it. */
  reasoning?: string;
  finish?: string;
  usage?: Record<string, unknown> | null;
  servedModel?: string;
  ms?: number;
  error?: string;
  status?: number;
}

/** One entry of a run's per-arm JSONL output. */
export interface RunRow extends CallResult {
  /** Stable resume key: `<turnIdx>:<arm>:<rep>`. */
  key: string;
  turnIdx: number;
  turnId: string;
  arm: string;
  rep: number;
}

/** One judge verdict row in a run dir's judgments JSONL. */
export interface JudgeRow {
  key: string;
  turnIdx: number;
  turnId: string;
  /** Which arm was shown as A / B (the blind order lives here, not in the prompt). */
  xArm: string;
  yArm: string;
  xFirst: boolean;
  scoreX?: number;
  scoreY?: number;
  winner?: string;
  why?: string;
  /** Hash of the `--judge-question` this verdict was judged under (with
   * `judgeModel`, the resume-cache key: a changed question/model re-judges). */
  questionHash?: string;
  judgeModel?: string;
  error?: string;
}
