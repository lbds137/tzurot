/**
 * The run manifest for `prompt:replay run` — the resume contract.
 *
 * The manifest records the inputs a run started with; a `--resume` must
 * continue THAT run, so the inputs are matched (paths AND content hashes)
 * before anything is appended — mismatched arms would append rows a later
 * score can't pair. The manifest is rewritten at the start of every
 * invocation, AFTER the guard and the resume match (an aborted re-run must
 * leave the original manifest untouched).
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

/** `--resume` must continue the run it names: a re-invocation whose RESOLVED
 * sample, variants, model, repeats or limit differ — or whose variants file
 * CONTENT / consumed sample turns have changed since the run started (same
 * path, edited file) — is refused. */
export function assertResumeMatchesManifest(
  runDir: string,
  options: ManifestInputs,
  repeats: number,
  turns: SavedTurn[]
): void {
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
  if (manifest.modelOverride !== expected.modelOverride) {
    mismatches.push(
      `--model (${String(manifest.modelOverride)} vs ${String(expected.modelOverride)})`
    );
  }
  if (manifest.repeats !== expected.repeats) {
    mismatches.push(`--repeats (${String(manifest.repeats)} vs ${String(expected.repeats)})`);
  }
  if (manifest.limit !== expected.limit) {
    mismatches.push(`--limit (${String(manifest.limit)} vs ${String(expected.limit)})`);
  }
  if (mismatches.length > 0) {
    throw new UsageError(
      `--resume refused — the run dir was started with different inputs: ${mismatches.join('; ')}. ` +
        'Re-run with the original flags or a new --label.'
    );
  }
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
}

/** Write the run-start manifest, mode 0600. */
export function writeManifest(args: WriteManifestArgs): void {
  const { runDir, options, label, arms, repeats, turns } = args;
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
    startedAt: new Date().toISOString(),
  };
  const file = join(runDir, 'manifest.json');
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}
