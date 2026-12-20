/**
 * Goldens mining + anonymization command registrations.
 *
 * Lives beside `memory.ts` (which is near its line budget) and is wired in
 * from `registerMemoryCommands`.
 */

import type { CAC } from 'cac';
import type { Environment } from '../utils/env-runner.js';
import { parseIntFlag, rawOptionValue } from '../utils/cli-args.js';
import { UsageError } from '../utils/errors.js';

const ENV_OPTION = '--env <env>';
const ENV_OPTION_DESC = 'Environment: local, dev, or prod';
const ENV_OPTION_DEFAULT = { default: 'dev' } as const;

const PERSONA_OPTION = '--persona-id <uuid>';
const PERSONA_OPTION_DESC = 'Persona UUID to mine (required)';
const OWNER_OPTION = '--owner <discordId>';
const OWNER_OPTION_DESC = 'Operator Discord snowflake — only their personas mine (required)';
const SAMPLE_OPTION = '--sample <n>';
const HISTORY_WINDOW_OPTION = '--history-window <n>';
const HISTORY_WINDOW_OPTION_DESC = 'Prior turns to capture per golden (default 50)';
const OUT_OPTION = '--out <dir>';
const OUT_OPTION_DESC = 'Output dir (default reports/goldens-mining — gitignored)';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePositiveIntOption(
  raw: string | number | undefined,
  flag: string
): number | undefined {
  return parseIntFlag(raw, flag, { min: 1 });
}

/**
 * Validate a required `--persona-id` UUID, throwing a `UsageError` when it is
 * absent or malformed.
 */
function requirePersonaId(raw: string | undefined): string {
  if (raw === undefined) {
    throw new UsageError('--persona-id is required');
  }
  if (!UUID_RE.test(raw)) {
    throw new UsageError(`--persona-id must be a UUID (got '${raw}')`);
  }
  return raw;
}

/**
 * Read required `--owner` Discord snowflake from raw argv so cac does not
 * coerce an 18-digit snowflake into a precision-losing JS number.
 */
function requireOwnerDiscordId(): string {
  const ownerDiscordId = rawOptionValue(process.argv, '--owner');
  if (ownerDiscordId === undefined || ownerDiscordId.length === 0) {
    throw new UsageError('--owner is required (operator Discord snowflake)');
  }
  return ownerDiscordId;
}

function registerMemoryGoldensAndAnonymize(cli: CAC): void {
  cli
    .command(
      'memory:mine-goldens',
      "Mine a stratified sample of a persona's memories for retrieval-eval goldens"
    )
    .option(ENV_OPTION, ENV_OPTION_DESC, ENV_OPTION_DEFAULT)
    .option(PERSONA_OPTION, PERSONA_OPTION_DESC)
    .option('--personality-ids <csv>', 'Personality UUIDs to include (default: top 2 by count)')
    .option(SAMPLE_OPTION, 'Target sample size (default 800)')
    .option(OUT_OPTION, OUT_OPTION_DESC)
    .action(
      async (options: {
        env?: Environment;
        personaId?: string;
        personalityIds?: string;
        sample?: string;
        out?: string;
      }) => {
        const personaId = requirePersonaId(options.personaId);
        // Fail loudly on a garbage --sample: NaN comparisons are all false, so
        // it would otherwise degrade into nonsense quota math silently.
        const sampleSize = parsePositiveIntOption(options.sample, '--sample');
        const { mineGoldens } = await import('../memory/mine-goldens.js');
        await mineGoldens({
          env: options.env ?? 'dev',
          personaId,
          personalityIds: options.personalityIds
            ?.split(',')
            .map(id => id.trim())
            .filter(id => id.length > 0),
          sampleSize,
          outDir: options.out,
        });
      }
    );

  cli
    .command(
      'memory:anonymize-goldens',
      'Apply an owner-reviewed swap map to the mined corpus (emits the LOCAL, gitignored eval corpus)'
    )
    .option('--in <dir>', 'Working dir with corpus-raw.json (default reports/goldens-mining)')
    .option(
      '--swap-map <file>',
      'Reviewed swap-map filename in the working dir (default swap-map.json)'
    )
    .option('--out <file>', 'Output file (default reports/goldens-mining/retrieval-corpus.json)')
    .action(async (options: { in?: string; swapMap?: string; out?: string }) => {
      const { anonymizeGoldens } = await import('../memory/goldens-anonymize.js');
      await anonymizeGoldens({
        inDir: options.in,
        swapMapFile: options.swapMap,
        outFile: options.out,
      });
    });
}

function registerConversationGoldensCommand(cli: CAC): void {
  cli
    .command(
      'memory:mine-conversation-goldens',
      'Mine real user turns + their preceding conversation window (the fold input) for the retrieval re-baseline'
    )
    .option(ENV_OPTION, ENV_OPTION_DESC, ENV_OPTION_DEFAULT)
    .option(OWNER_OPTION, OWNER_OPTION_DESC)
    .option(PERSONA_OPTION, PERSONA_OPTION_DESC)
    .option(SAMPLE_OPTION, 'Target golden count across all styles (default 40)')
    .option(HISTORY_WINDOW_OPTION, HISTORY_WINDOW_OPTION_DESC)
    .option(OUT_OPTION, OUT_OPTION_DESC)
    .action(
      async (options: {
        env?: Environment;
        personaId?: string;
        sample?: string;
        historyWindow?: string;
        out?: string;
      }) => {
        const ownerDiscordId = requireOwnerDiscordId();
        const personaId = requirePersonaId(options.personaId);
        const sampleSize = parsePositiveIntOption(options.sample, '--sample');
        const historyWindow = parsePositiveIntOption(options.historyWindow, '--history-window');
        const { mineConversationGoldens } = await import('../memory/mine-conversation-goldens.js');
        await mineConversationGoldens({
          env: options.env ?? 'dev',
          ownerDiscordId,
          personaId,
          sampleSize,
          historyWindow,
          outDir: options.out,
        });
      }
    );
}

function registerAttachmentGoldensCommand(cli: CAC): void {
  cli
    .command(
      'memory:mine-attachment-goldens',
      'Mine attachment-bearing user turns (image descriptions, voice transcripts) for the search-query allocation A/B'
    )
    .option(ENV_OPTION, ENV_OPTION_DESC, ENV_OPTION_DEFAULT)
    .option(OWNER_OPTION, OWNER_OPTION_DESC)
    .option(PERSONA_OPTION, PERSONA_OPTION_DESC)
    .option(SAMPLE_OPTION, 'Target golden count across kinds (default 24)')
    .option(HISTORY_WINDOW_OPTION, HISTORY_WINDOW_OPTION_DESC)
    .option(OUT_OPTION, OUT_OPTION_DESC)
    .action(
      async (options: {
        env?: Environment;
        personaId?: string;
        sample?: string;
        historyWindow?: string;
        out?: string;
      }) => {
        const ownerDiscordId = requireOwnerDiscordId();
        const personaId = requirePersonaId(options.personaId);
        const sampleSize = parsePositiveIntOption(options.sample, '--sample');
        const historyWindow = parsePositiveIntOption(options.historyWindow, '--history-window');
        const { mineAttachmentGoldens } = await import('../memory/mine-attachment-goldens.js');
        await mineAttachmentGoldens({
          env: options.env ?? 'dev',
          ownerDiscordId,
          personaId,
          sampleSize,
          historyWindow,
          outDir: options.out,
        });
      }
    );
}

/** Register all goldens mining and anonymization commands. */
export function registerGoldensCommands(cli: CAC): void {
  registerMemoryGoldensAndAnonymize(cli);
  registerConversationGoldensCommand(cli);
  registerAttachmentGoldensCommand(cli);
}
