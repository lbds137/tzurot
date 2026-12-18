/**
 * `prompt:replay save` — mine dev `llm_diagnostic_logs` into a local sample
 * JSON so saved turns outlive the 7-day diagnostic retention window.
 *
 * Filter (the diagnostic-log analogue of the owner-only rule, mirroring the
 * task-1346 prototype's pull query): `user_id = <owner discord id>`,
 * `provider = 'zai-coding'` (the replay target endpoint — an OpenRouter-logged
 * turn would replay against a paid key), `(data->'error') IS NULL`,
 * `created_at >= now() - <days>`. Output is
 * LOCAL-ONLY (gitignored `reports/`), mode 0600 file / 0700 dir — it carries
 * conversation-derived payloads. The console summary prints counts, the
 * output path, the newest turn's age and a token estimate — never message
 * content or user ids.
 */

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import type { Environment } from '../../utils/env-runner.js';
import type { SampleFile, SavedTurn } from './types.js';

const DEFAULT_OUT_DIR = 'reports/prompt-replay';
const RETENTION_DAYS_DEFAULT = 7;
/** Hard cap on mined rows — --days is unbounded upward, so the window alone
 * doesn't bound the query (03-database § Bounded Queries). */
const MAX_ROWS = 2000;

export interface SaveReplaySampleOptions {
  env: Environment;
  /** Discord snowflake of the operator whose turns are minable. */
  ownerDiscordId: string;
  /** Look-back window in days (default 7 — the retention window). */
  days?: number;
  outPath?: string;
  /** Base dir for the gitignored reports/ tree (defaults to cwd; tests inject
   * a temp dir instead of chdir, which vitest workers forbid). */
  outRoot?: string;
}

/** Local-calendar YYYY-MM-DD (the sample filename, not a timestamp claim). */
export function localDateStamp(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Tokens estimate for one stored payload: the logged estimate when present,
 * else chars/4 over the assembled messages. */
export function turnTokenEstimate(turn: SavedTurn): number {
  const assembled = turn.data.assembledPrompt;
  if (assembled?.totalTokenEstimate !== undefined && assembled.totalTokenEstimate !== null) {
    return assembled.totalTokenEstimate;
  }
  const chars = (assembled?.messages ?? []).reduce((sum, m) => sum + m.content.length, 0);
  return Math.ceil(chars / 4);
}

interface DiagnosticRow {
  id: string;
  request_id: string;
  created_at: Date;
  personality_id: string | null;
  channel_id: string | null;
  guild_id: string | null;
  model: string;
  provider: string;
  duration_ms: number;
  data: SavedTurn['data'];
}

function toSavedTurn(row: DiagnosticRow): SavedTurn {
  return {
    id: row.id,
    requestId: row.request_id,
    createdAt: new Date(row.created_at).toISOString(),
    personalityId: row.personality_id,
    channelId: row.channel_id,
    guildId: row.guild_id,
    model: row.model,
    provider: row.provider,
    durationMs: row.duration_ms,
    data: row.data,
  };
}

/** Mine the sample. See the module header for scope and privacy invariants. */
export async function saveReplaySample(options: SaveReplaySampleOptions): Promise<void> {
  const days = options.days ?? RETENTION_DAYS_DEFAULT;
  const outPath = options.outPath ?? join(DEFAULT_OUT_DIR, `sample-${localDateStamp()}.json`);
  // Privacy invariant, ENFORCED not just stated: the sample carries real
  // conversation content and must stay under the gitignored reports/ tree.
  const root = options.outRoot ?? process.cwd();
  const resolvedOut = resolve(root, outPath);
  if (!resolvedOut.startsWith(`${resolve(root, 'reports')}${sep}`)) {
    throw new Error(`--out must resolve under reports/ (gitignored), got: ${outPath}`);
  }

  const { getPrismaForEnv } = await import('../../memory/prisma-env.js');
  const { prisma, disconnect } = await getPrismaForEnv(options.env);
  try {
    const rows = await prisma.$queryRaw<DiagnosticRow[]>`
      SELECT l.id, l.request_id, l.created_at, l.personality_id, l.channel_id,
             l.guild_id, l.model, l.provider, l.duration_ms, l.data
      FROM llm_diagnostic_logs l
      WHERE l.user_id = ${options.ownerDiscordId}
        AND l.provider = 'zai-coding'
        AND (l.data->'error') IS NULL
        AND l.created_at >= now() - make_interval(days => ${days})
      ORDER BY l.created_at ASC
      LIMIT ${MAX_ROWS}
    `;
    const turns = rows.map(toSavedTurn);
    // --days is unbounded upward, so LIMIT is what bounds the query: a full
    // result means the window's mining was capped, which the operator must
    // know (older turns are silently absent from the sample).
    if (rows.length === MAX_ROWS) {
      console.warn(
        `WARNING: mining was capped at MAX_ROWS=${MAX_ROWS} — the look-back window holds more turns ` +
          'than were saved. Narrow --days or raise the cap to mine the rest.'
      );
    }

    const sample: SampleFile = {
      savedAt: new Date().toISOString(),
      env: options.env,
      days,
      turns,
    };
    mkdirSync(dirname(resolvedOut), { recursive: true, mode: 0o700 });
    // mkdirSync's mode applies only to dirs it creates — a pre-existing leaf
    // dir keeps its old (possibly looser) mode, so enforce 0700 after.
    chmodSync(dirname(resolvedOut), 0o700);
    writeFileSync(resolvedOut, `${JSON.stringify(sample, null, 2)}\n`, { mode: 0o600 });
    chmodSync(resolvedOut, 0o600);

    const newest = turns.reduce<number>(
      (max, turn) => Math.max(max, new Date(turn.createdAt).getTime()),
      0
    );
    const newestAgeHours = newest === 0 ? 0 : (Date.now() - newest) / 3_600_000;
    const tokenEstimate = turns.reduce((sum, turn) => sum + turnTokenEstimate(turn), 0);
    console.log(
      `Saved ${turns.length} turns to ${resolvedOut} (LOCAL-ONLY, gitignored, mode 600).`
    );
    console.log(
      `Newest saved turn: ${newestAgeHours.toFixed(1)}h old · total token estimate ≈ ${tokenEstimate}`
    );
  } finally {
    await disconnect();
  }
}
