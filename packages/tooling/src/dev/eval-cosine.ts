/**
 * Score greedy cosine similarity for string pairs against FACT_EQUIVALENCE_THRESHOLD.
 *
 * Uses LocalEmbeddingService by default (or an injected EmbeddingProvider for
 * deterministic unit tests), deduplicating unique strings before embedding.
 */

import { readFileSync } from 'node:fs';
import { FACT_EQUIVALENCE_THRESHOLD } from '@tzurot/common-types/constants/memory';
import { UsageError } from '../utils/errors.js';

export interface CosinePairInput {
  label?: string;
  a: string;
  b: string;
  expect?: 'match' | 'below';
}

export interface CosinePairResult {
  label: string;
  a: string;
  b: string;
  cosine: number;
  threshold: number;
  matched: boolean;
  expect?: 'match' | 'below';
  ok: boolean;
}

export interface EmbeddingProvider {
  getEmbedding(text: string): Promise<Float32Array | undefined>;
  cosineSimilarity(a: Float32Array, b: Float32Array): number;
}

export interface RunEvalCosineOptions {
  a?: string;
  b?: string;
  file?: string;
  stdin?: boolean;
  threshold?: number;
  json?: boolean;
  embeddings?: EmbeddingProvider;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertValidThreshold(threshold: number): void {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new UsageError(`Threshold must be a finite number in (0, 1], got: ${String(threshold)}`);
  }
}

function parsePairEntry(entry: unknown, index: number): CosinePairInput {
  if (!isPlainObject(entry)) {
    throw new UsageError(`Pair at index ${index} must be a plain object`);
  }
  if (typeof entry.a !== 'string' || entry.a.trim().length === 0) {
    throw new UsageError(`Pair at index ${index} must have a non-empty string "a"`);
  }
  if (typeof entry.b !== 'string' || entry.b.trim().length === 0) {
    throw new UsageError(`Pair at index ${index} must have a non-empty string "b"`);
  }
  if (entry.label !== undefined && typeof entry.label !== 'string') {
    throw new UsageError(`Pair at index ${index} has a non-string "label"`);
  }
  if (entry.expect !== undefined && entry.expect !== 'match' && entry.expect !== 'below') {
    throw new UsageError(
      `Pair at index ${index} has invalid "expect" (must be "match" or "below")`
    );
  }

  const pair: CosinePairInput = { a: entry.a, b: entry.b };
  if (entry.label !== undefined) {
    pair.label = entry.label;
  }
  if (entry.expect !== undefined) {
    pair.expect = entry.expect;
  }
  return pair;
}

/**
 * Parse and validate a JSON string containing an array of `{ label?, a, b, expect? }` pairs.
 */
export function parsePairFile(raw: string): CosinePairInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new UsageError(`Invalid JSON in pair file: ${detail}`);
  }

  if (!Array.isArray(parsed)) {
    throw new UsageError('Pair file root must be a JSON array');
  }
  if (parsed.length === 0) {
    throw new UsageError('Pair file must contain at least one pair');
  }

  return parsed.map((entry, index) => parsePairEntry(entry, index));
}

/**
 * Embed unique strings once and score cosine similarity for each pair against `threshold`.
 */
export async function scoreCosinePairs(
  pairs: readonly CosinePairInput[],
  embeddings: EmbeddingProvider,
  threshold = FACT_EQUIVALENCE_THRESHOLD
): Promise<CosinePairResult[]> {
  assertValidThreshold(threshold);

  const uniqueTexts = new Set<string>();
  for (const pair of pairs) {
    uniqueTexts.add(pair.a);
    uniqueTexts.add(pair.b);
  }

  const vectors = new Map<string, Float32Array>();
  for (const text of uniqueTexts) {
    const vector = await embeddings.getEmbedding(text);
    if (vector === undefined) {
      throw new Error(
        `Failed to compute embedding (undefined returned for text of length ${text.length})`
      );
    }
    vectors.set(text, vector);
  }

  return pairs.map(pair => {
    const vecA = vectors.get(pair.a);
    const vecB = vectors.get(pair.b);
    if (vecA === undefined || vecB === undefined) {
      throw new Error('Missing cached embedding vector for pair');
    }
    const cosine = embeddings.cosineSimilarity(vecA, vecB);
    const matched = cosine >= threshold;
    const ok = pair.expect === undefined ? true : pair.expect === 'match' ? matched : !matched;
    const label =
      pair.label !== undefined && pair.label.trim().length > 0
        ? pair.label
        : `${pair.a} <-> ${pair.b}`;

    const result: CosinePairResult = {
      label,
      a: pair.a,
      b: pair.b,
      cosine,
      threshold,
      matched,
      ok,
    };
    if (pair.expect !== undefined) {
      result.expect = pair.expect;
    }
    return result;
  });
}

function resolveInputPairs(options: RunEvalCosineOptions): CosinePairInput[] {
  const hasPositional = options.a !== undefined || options.b !== undefined;
  const hasFile = options.file !== undefined;
  const hasStdin = options.stdin === true;
  const modeCount = Number(hasPositional) + Number(hasFile) + Number(hasStdin);

  if (modeCount > 1) {
    throw new UsageError(
      'Provide only one input mode: positional <a> <b>, --file <path>, or --stdin'
    );
  }
  if (modeCount === 0) {
    throw new UsageError('Provide positional <a> <b>, --file <path>, or --stdin');
  }

  if (hasStdin) {
    const raw = readFileSync(0, 'utf8');
    return parsePairFile(raw);
  }

  if (hasFile) {
    const filePath = options.file;
    if (filePath === undefined || filePath.trim().length === 0) {
      throw new UsageError('--file <path> must not be empty');
    }
    const raw = readFileSync(filePath, 'utf8');
    return parsePairFile(raw);
  }

  if (options.a === undefined || options.b === undefined) {
    throw new UsageError('Both positional arguments <a> and <b> are required');
  }
  if (options.a.trim().length === 0 || options.b.trim().length === 0) {
    throw new UsageError('Positional arguments <a> and <b> must be non-empty strings');
  }
  return [{ a: options.a, b: options.b }];
}

async function scoreWithLocalEmbeddings(
  pairs: readonly CosinePairInput[],
  threshold: number
): Promise<CosinePairResult[]> {
  const { LocalEmbeddingService } = await import('@tzurot/embeddings');
  const svc = new LocalEmbeddingService();
  try {
    const ready = await svc.initialize();
    if (!ready) {
      throw new Error('LocalEmbeddingService failed to initialize');
    }
    return await scoreCosinePairs(pairs, svc, threshold);
  } finally {
    await svc.shutdown();
  }
}

function printResults(
  results: readonly CosinePairResult[],
  threshold: number,
  json: boolean
): void {
  const failedCount = results.filter(r => !r.ok).length;

  if (json) {
    console.log(
      JSON.stringify({ threshold, total: results.length, failed: failedCount, results }, null, 2)
    );
    return;
  }

  for (const r of results) {
    const status = r.ok ? 'ok  ' : 'FAIL';
    const comparator = r.matched ? '>=' : '< ';
    console.log(
      `${status} | ${r.cosine.toFixed(4)} | ${comparator}${r.threshold.toFixed(2)} | ${r.label}`
    );
  }
  console.log(
    `Total: ${results.length}, Failed: ${failedCount}, Threshold: ${threshold.toFixed(2)}`
  );
}

/**
 * CLI entry point for `pnpm ops dev:eval-cosine`.
 */
export async function runEvalCosine(options: RunEvalCosineOptions): Promise<CosinePairResult[]> {
  const threshold = options.threshold ?? FACT_EQUIVALENCE_THRESHOLD;
  assertValidThreshold(threshold);

  const pairs = resolveInputPairs(options);
  const results =
    options.embeddings !== undefined
      ? await scoreCosinePairs(pairs, options.embeddings, threshold)
      : await scoreWithLocalEmbeddings(pairs, threshold);

  printResults(results, threshold, options.json === true);

  if (results.some(r => !r.ok)) {
    process.exitCode = 1;
  }

  return results;
}
