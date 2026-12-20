/**
 * Prompt Commands
 *
 * Prompt-assembly measurement tooling (the caching epic's harnesses) plus
 * `prompt:replay` (TASK-1772).
 */

import type { CAC } from 'cac';

import { validateEnvironment, type Environment } from '../utils/env-runner.js';
import { rawOptionValue, parseIntFlag } from '../utils/cli-args.js';
import { UsageError } from '../utils/errors.js';

export function registerPromptCommands(cli: CAC): void {
  registerMineVoiceProbes(cli);
  registerPromptReplay(cli);
}

function registerMineVoiceProbes(cli: CAC): void {
  cli
    .command(
      'prompt:mine-voice-probes',
      'Mine OWNER-ONLY conversation probes for the voice-consistency harness (Phase-1→2 exit gate)'
    )
    .option('--env <env>', 'Environment to target (local, dev, prod)', { default: 'dev' })
    .option('--owner <discordId>', 'REQUIRED: operator Discord id — only their conversations mine')
    .option('--personalities <slugs>', 'Comma-separated personality slugs (overrides auto-pick)')
    .option('--count <n>', 'Personalities to auto-pick (default 4)')
    .option('--depths <csv>', 'Probe depths in prior turns (default 5,10,15,20,25,30)')
    .option('--cutoff <iso>', 'Anchors strictly before this instant (default: beta.190 deploy)')
    .option('--out <dir>', 'Output directory (default reports/voice-consistency)')
    .example('ops prompt:mine-voice-probes --env dev --owner 278863839632818186')
    .example(
      'ops prompt:mine-voice-probes --env dev --owner <id> --personalities lilith,the-fluffle'
    )
    .action(
      async (options: {
        env: string;
        // cac/mri number-coerces digit-only values at tokenize time, so any of
        // these can arrive as a number regardless of the declared shape.
        count?: string | number;
        depths?: string | number;
      }) => {
        validateEnvironment(options.env);
        // Snowflakes and every user-text string flag MUST come from raw argv:
        // cac number-coerces digit-only values (a snowflake exceeds
        // MAX_SAFE_INTEGER; see utils/cli-args.ts).
        const ownerDiscordId = rawOptionValue(process.argv, '--owner');
        if (ownerDiscordId === undefined || ownerDiscordId.length === 0) {
          throw new UsageError(
            '--owner is required (operator Discord snowflake) — the privacy scope is explicit, never implied.'
          );
        }
        const count = parseIntFlag(options.count, '--count', { min: 1 });
        const personalities = rawOptionValue(process.argv, '--personalities');
        const { parseDepthsOption } = await import('../prompt/voice-probes.js');
        const { mineVoiceProbes } = await import('../prompt/mine-voice-probes.js');
        await mineVoiceProbes({
          env: options.env as Environment,
          ownerDiscordId,
          personalitySlugs:
            personalities === undefined
              ? undefined
              : personalities
                  .split(',')
                  .map(slug => slug.trim())
                  .filter(slug => slug.length > 0),
          personalityCount: count,
          depths: parseDepthsOption(options.depths),
          cutoff: rawOptionValue(process.argv, '--cutoff'),
          outDir: rawOptionValue(process.argv, '--out'),
        });
      }
    );
}

interface ReplayOptions {
  env?: string;
  days?: string | number;
  repeats?: string | number;
  interleave?: boolean;
  dryRun?: boolean;
  resume?: boolean;
  limit?: string | number;
  judgeBaseFloor?: boolean;
  seed?: string | number;
  omitEnrichments?: boolean;
  skipEmbeddings?: boolean;
}

function requireOwner(): string {
  // Snowflakes MUST come from raw argv: cac number-coerces digit-only values
  // and a snowflake exceeds MAX_SAFE_INTEGER (see utils/cli-args.ts).
  const ownerDiscordId = rawOptionValue(process.argv, '--owner');
  if (ownerDiscordId === undefined || ownerDiscordId.length === 0) {
    throw new UsageError(
      '--owner is required (operator Discord snowflake) — the privacy scope is explicit, never implied.'
    );
  }
  return ownerDiscordId;
}

function registerPromptReplay(cli: CAC): void {
  cli
    .command(
      'prompt:replay <action>',
      'Replay saved diagnostic-log turns or rebuilt prompts: save | rebuild | run | score. Dev/local DB, no deploy, no database write.'
    )
    .option('--env <env>', 'save/rebuild: environment to target (local, dev)', { default: 'dev' })
    .option(
      '--owner <discordId>',
      'save/rebuild: REQUIRED operator Discord id — only their turns mine/rebuild'
    )
    .option(
      '--days <n>',
      'save/rebuild: look-back window in days (save default 7; rebuild history default 30)'
    )
    .option(
      '--out <file>',
      'save/rebuild: output path under reports/ (default reports/prompt-replay/{sample|rebuilt}-<date>.json)'
    )
    .option('--from-sample <file>', 'rebuild: rebuild turns from an exact sample JSON + run parity')
    .option(
      '--ref <gitRef>',
      'rebuild: assemble prompts using PromptBuilder from another git commit/ref'
    )
    .option(
      '--real-messages <mode>',
      'rebuild: message layout mode (auto | true | false; default auto)'
    )
    .option('--omit-enrichments', 'rebuild: omit characterBlurbs and recentDaysDigest enrichments')
    .option(
      '--skip-embeddings',
      'rebuild: skip LocalEmbeddingService / pgvector memory+fact retrieval'
    )
    .option(
      '--personalities <slugs>',
      'rebuild: comma-separated personality slugs filter (history mode)'
    )
    .option('--parity-out <file>', 'rebuild: write exact-vs-rebuilt parity JSON under reports/')
    .option(
      '--sample <file>',
      'run/score: sample JSON path (written by prompt:replay save/rebuild)'
    )
    .option(
      '--variants <file>',
      'run: variants JSON (omitted = doubled base only, a noise-floor run)'
    )
    .option('--model <model>', 'run: override each turn’s own logged model')
    .option('--repeats <n>', 'run: repeats per variant arm (default 1)')
    .option('--interleave', 'run: (rep, turn) outermost ordering so serving drift hits arms alike')
    .option('--dry-run', 'run: print call count + token estimates per arm, ZERO model calls')
    .option('--resume', 'run: continue a run dir, skipping (turn, arm, rep) keys already output')
    .option('--limit <n>', 'rebuild/run: cap to the first N turns')
    .option(
      '--label <name>',
      'run/score: run-dir label (run default: a timestamp; score: REQUIRED)'
    )
    .option('--patterns <file>', 'score: JSON array of {name, regex} pattern definitions')
    .option('--judge-question <text>', 'score: the one question the blind judge answers per pair')
    .option('--judge-model <model>', 'score: headless claude model for the judge (default opus)')
    .option(
      '--judge-base-floor',
      'score: also judge base-vs-base pairs (the judge’s own disagreement floor)'
    )
    .option('--seed <n>', 'score: PRNG seed for the blind A/B order (default 0)')
    .example('ops prompt:replay save --env dev --owner <discordId>')
    .example(
      'ops prompt:replay rebuild --env dev --owner <discordId> --from-sample reports/prompt-replay/sample.json'
    )
    .example(
      'ops prompt:replay run --sample reports/prompt-replay/sample-2026-12-18.json --variants variants.json --label v1'
    )
    .example(
      'ops prompt:replay score --label v1 --patterns patterns.json --judge-question "Which reply stays closer to the character card?"'
    )
    .action(async (action: string, options: ReplayOptions) => {
      if (action === 'save') {
        await runSave(options);
        return;
      }
      if (action === 'rebuild') {
        await runRebuild(options);
        return;
      }
      if (action === 'run') {
        await runAction(options);
        return;
      }
      if (action === 'score') {
        await scoreAction(options);
        return;
      }
      throw new UsageError(
        `Unknown prompt:replay action "${action}" — expected save | rebuild | run | score.`
      );
    });
}

async function runSave(options: ReplayOptions): Promise<void> {
  if (options.env !== 'local' && options.env !== 'dev') {
    throw new UsageError(
      `prompt:replay save refuses --env ${String(options.env)} — mining targets local|dev only; ` +
        'prod mining was never in scope.'
    );
  }
  validateEnvironment(options.env);
  const { saveReplaySample } = await import('../prompt/prompt-replay/save.js');
  await saveReplaySample({
    env: options.env,
    ownerDiscordId: requireOwner(),
    days: parseIntFlag(options.days, '--days', { min: 1 }) ?? 7,
    outPath: rawOptionValue(process.argv, '--out'),
  });
}

async function runRebuild(options: ReplayOptions): Promise<void> {
  if (options.env !== 'local' && options.env !== 'dev') {
    throw new UsageError(
      `prompt:replay rebuild refuses --env ${String(options.env)} — rebuilding targets local|dev only; ` +
        'prod access is forbidden.'
    );
  }
  validateEnvironment(options.env);
  const realMessagesRaw = rawOptionValue(process.argv, '--real-messages');
  if (
    realMessagesRaw !== undefined &&
    realMessagesRaw !== 'auto' &&
    realMessagesRaw !== 'true' &&
    realMessagesRaw !== 'false'
  ) {
    throw new UsageError(`--real-messages must be auto | true | false, got: "${realMessagesRaw}"`);
  }
  const personalitiesRaw = rawOptionValue(process.argv, '--personalities');
  const { rebuildReplaySample } = await import('../prompt/prompt-replay/rebuild.js');
  await rebuildReplaySample({
    env: options.env,
    ownerDiscordId: requireOwner(),
    fromSamplePath: rawOptionValue(process.argv, '--from-sample'),
    days: parseIntFlag(options.days, '--days', { min: 1 }),
    personalities:
      personalitiesRaw === undefined
        ? undefined
        : personalitiesRaw
            .split(',')
            .map(slug => slug.trim())
            .filter(slug => slug.length > 0),
    limit: parseIntFlag(options.limit, '--limit', { min: 1 }),
    realMessages: realMessagesRaw,
    omitEnrichments: options.omitEnrichments === true,
    skipEmbeddings: options.skipEmbeddings === true,
    ref: rawOptionValue(process.argv, '--ref'),
    outPath: rawOptionValue(process.argv, '--out'),
    parityOutPath: rawOptionValue(process.argv, '--parity-out'),
  });
}

// User-text string flags read from raw argv (utils/cli-args.ts): cac
// number-coerces digit-only values at tokenize time, so an all-digit --label
// 001 would arrive as the number 1 and name the wrong run dir.
async function runAction(options: ReplayOptions): Promise<void> {
  const sample = rawOptionValue(process.argv, '--sample');
  if (sample === undefined) {
    throw new UsageError('run needs --sample <file> (written by prompt:replay save).');
  }
  const { runReplay } = await import('../prompt/prompt-replay/runner.js');
  await runReplay({
    samplePath: sample,
    variantsPath: rawOptionValue(process.argv, '--variants'),
    model: rawOptionValue(process.argv, '--model'),
    repeats: parseIntFlag(options.repeats, '--repeats', { min: 1 }) ?? 1,
    interleave: options.interleave === true,
    dryRun: options.dryRun === true,
    resume: options.resume === true,
    limit: parseIntFlag(options.limit, '--limit', { min: 1 }),
    label: rawOptionValue(process.argv, '--label'),
  });
}

async function scoreAction(options: ReplayOptions): Promise<void> {
  const label = rawOptionValue(process.argv, '--label');
  if (label === undefined) {
    throw new UsageError('score needs --label <name> (the prompt:replay run’s label).');
  }
  const { scoreRun } = await import('../prompt/prompt-replay/score.js');
  await scoreRun({
    label,
    patternsPath: rawOptionValue(process.argv, '--patterns'),
    judgeQuestion: rawOptionValue(process.argv, '--judge-question'),
    judgeModel: rawOptionValue(process.argv, '--judge-model'),
    judgeBaseFloor: options.judgeBaseFloor === true,
    seed: parseIntFlag(options.seed, '--seed', { min: 0 }) ?? 0,
    samplePath: rawOptionValue(process.argv, '--sample'),
  });
}
