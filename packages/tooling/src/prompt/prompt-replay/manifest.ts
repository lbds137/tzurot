/**
 * The run manifest for `prompt:replay run` — the resume contract.
 *
 * The manifest records the inputs a run started with; a `--resume` must
 * continue THAT run, so the inputs are matched (paths AND content hashes)
 * before anything is appended — mismatched arms would append rows a later
 * score can't pair. The manifest is rewritten at the start of every
 * invocation, AFTER the guard and the resume match (an aborted re-run must
 * leave the original manifest untouched). A resume rewrites with the ORIGINAL
 * `startedAt` carried over and a fresh `resumedAt` — the manifest keeps
 * recording when the run actually started, not when it was last resumed.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { UsageError } from '../../utils/errors.js';
import type { SavedTurn } from './types.js';

/** The run-start inputs the manifest records — structurally satisfied by
 * runner.ts's RunReplayOptions (the manifest needs only the input flags). */
export interface ManifestInputs {
  samplePath: string;
  variantsPath?: string;
  model?: string;
  limit?: number;
  interleave?: boolean;
}

export interface ReplayManifest {
  label: string;
  samplePath: string;
  variantsPath: string | null;
  /** sha256 (hex, first 16 chars) of the CONSUMED turns slice at run start —
   * resume matches contents, not just paths. Turns APPENDED to the sample
   * after the run started are fine (resume replays them); an edited or
   * removed already-consumed turn is not. */
  sampleTurnsHash: string;
  sampleTurnsCount: number;
  /** sha256 (hex, first 16 chars) of the variants file CONTENTS at run start. */
  variantsHash: string | null;
  modelOverride: string | null;
  repeats: number;
  limit: number | null;
  /** Whether the run was started with `--interleave` (resume matches it).
   * Optional: manifests from before the field existed read as undefined. */
  interleave?: boolean;
  /** When the run FIRST started — carried through resume rewrites. */
  startedAt?: string;
  /** When the most recent resume rewrote the manifest; fresh runs omit it. */
  resumedAt?: string;
}

/** sha256 hex, first 16 chars — a resume-mismatch fingerprint, not a
 * cryptographic guarantee. */
function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16);
}

/** Content hash of the consumed turns slice (whole-file hashing would refuse
 * the legitimate grow-the-sample-and-resume workflow over changed file
 * metadata like savedAt). */
export function turnSliceHash(turns: SavedTurn[]): string {
  return createHash('sha256').update(JSON.stringify(turns)).digest('hex').slice(0, 16);
}

/** One scalar resume-input mismatch, in the shared `--flag (a vs b)` shape. */
function pushMismatch(
  mismatches: string[],
  flag: string,
  recorded: unknown,
  expected: unknown
): void {
  if (recorded !== expected) {
    mismatches.push(`${flag} (${String(recorded)} vs ${String(expected)})`);
  }
}

/** `--resume` must continue the run it names: a re-invocation whose RESOLVED
 * sample, variants, model, repeats, limit or interleave differ — or whose
 * variants file CONTENT / consumed sample turns have changed since the run
 * started (same path, edited file) — is refused. Returns the parsed manifest
 * (the caller rewrites it right after and carries `startedAt` from here, so
 * the read happens BEFORE the rewrite). */
export function assertResumeMatchesManifest(
  runDir: string,
  options: ManifestInputs,
  repeats: number,
  turns: SavedTurn[]
): ReplayManifest {
  const file = join(runDir, 'manifest.json');
  if (!existsSync(file)) {
    throw new UsageError(
      `--resume: no manifest.json in ${runDir} — a resume needs the run dir it continues.`
    );
  }
  const manifest = JSON.parse(readFileSync(file, 'utf-8')) as ReplayManifest;
  const expected = {
    samplePath: resolve(options.samplePath),
    variantsPath: options.variantsPath === undefined ? null : resolve(options.variantsPath),
    modelOverride: options.model ?? null,
    repeats,
    limit: options.limit ?? null,
    interleave: options.interleave === true,
  };
  const mismatches: string[] = [];
  if (manifest.samplePath !== expected.samplePath) {
    mismatches.push(`--sample (${manifest.samplePath} vs ${expected.samplePath})`);
  } else if (typeof manifest.sampleTurnsHash === 'string') {
    // Hash checked only when the path already matched (and the manifest
    // recorded one — a pre-hash manifest can't be verified, not refused).
    const slice = turns.slice(0, manifest.sampleTurnsCount);
    if (turnSliceHash(slice) !== manifest.sampleTurnsHash) {
      mismatches.push(`--sample content changed since the run started (${expected.samplePath})`);
    }
  }
  if (manifest.variantsPath !== expected.variantsPath) {
    mismatches.push(
      `--variants (${String(manifest.variantsPath)} vs ${String(expected.variantsPath)})`
    );
  } else if (expected.variantsPath !== null && typeof manifest.variantsHash === 'string') {
    const hash = fileHash(expected.variantsPath);
    if (manifest.variantsHash !== hash) {
      mismatches.push(
        `--variants content changed since the run started (${expected.variantsPath})`
      );
    }
  }
  pushMismatch(mismatches, '--model', manifest.modelOverride, expected.modelOverride);
  pushMismatch(mismatches, '--repeats', manifest.repeats, expected.repeats);
  pushMismatch(mismatches, '--limit', manifest.limit, expected.limit);
  // A manifest from before the interleave field records undefined — tolerated
  // as "not interleaved", but a RECORDED value must match: resuming with the
  // flag flipped reorders the replay without re-running what the original
  // order already covered.
  pushMismatch(mismatches, '--interleave', manifest.interleave === true, expected.interleave);
  if (mismatches.length > 0) {
    throw new UsageError(
      `--resume refused — the run dir was started with different inputs: ${mismatches.join('; ')}. ` +
        'Re-run with the original flags or a new --label.'
    );
  }
  return manifest;
}

export interface WriteManifestArgs {
  runDir: string;
  options: ManifestInputs;
  label: string;
  /** The arm names the run will produce (base, base2, variant:<name>). */
  arms: string[];
  repeats: number;
  /** The CONSUMED turns (post-`--limit` slice) — hashed into the manifest. */
  turns: SavedTurn[];
  /** The ORIGINAL run's `startedAt`, carried through a `--resume` rewrite so
   * the manifest keeps recording when the run actually started; the rewrite
   * records `resumedAt` alongside it. Undefined on a fresh run, which stamps
   * `startedAt` now and omits `resumedAt`. */
  resumedStartedAt?: string;
}

/** Write the run-start manifest, mode 0600. */
export function writeManifest(args: WriteManifestArgs): void {
  const { runDir, options, label, arms, repeats, turns, resumedStartedAt } = args;
  const manifest = {
    label,
    samplePath: resolve(options.samplePath),
    variantsPath: options.variantsPath === undefined ? null : resolve(options.variantsPath),
    sampleTurnsHash: turnSliceHash(turns),
    sampleTurnsCount: turns.length,
    variantsHash: options.variantsPath === undefined ? null : fileHash(options.variantsPath),
    modelOverride: options.model ?? null,
    repeats,
    limit: options.limit ?? null,
    interleave: options.interleave === true,
    arms,
    startedAt: resumedStartedAt ?? new Date().toISOString(),
    // Fresh runs keep the pre-resume shape exactly — no resumedAt field.
    ...(resumedStartedAt === undefined ? {} : { resumedAt: new Date().toISOString() }),
  };
  const file = join(runDir, 'manifest.json');
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}
