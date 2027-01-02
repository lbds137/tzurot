import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FACT_EQUIVALENCE_THRESHOLD } from '@tzurot/common-types/constants/memory';
import { UsageError } from '../utils/errors.js';
import {
  parsePairFile,
  scoreCosinePairs,
  runEvalCosine,
  type EmbeddingProvider,
} from './eval-cosine.js';

const { mockReadStdin } = vi.hoisted(() => ({
  mockReadStdin: vi.fn<() => string>(),
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (args[0] === 0) {
        return mockReadStdin();
      }
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

const mockInitialize = vi.fn<() => Promise<boolean>>();
const mockShutdown = vi.fn<() => Promise<void>>();
const mockGetEmbedding = vi.fn<(text: string) => Promise<Float32Array | undefined>>();
const mockCosineSimilarity = vi.fn<(a: Float32Array, b: Float32Array) => number>();

vi.mock('@tzurot/embeddings', () => ({
  LocalEmbeddingService: class MockLocalEmbeddingService {
    initialize = mockInitialize;
    shutdown = mockShutdown;
    getEmbedding = mockGetEmbedding;
    cosineSimilarity = mockCosineSimilarity;
  },
}));

function dotCosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function makeFakeProvider(
  vectors: Record<string, number[]>
): EmbeddingProvider & { getEmbedding: ReturnType<typeof vi.fn> } {
  const getEmbedding = vi.fn(async (text: string): Promise<Float32Array | undefined> => {
    const raw = vectors[text];
    return raw === undefined ? undefined : Float32Array.from(raw);
  });
  return {
    getEmbedding,
    cosineSimilarity: dotCosine,
  };
}

describe('parsePairFile', () => {
  it('parses valid pairs with optional label and expect fields', () => {
    const raw = JSON.stringify([
      { a: 'Alice has a cat', b: 'Alice owns a cat' },
      { label: 'same-fact', a: 'x', b: 'y', expect: 'match' },
      { label: 'different', a: 'x', b: 'z', expect: 'below' },
    ]);

    expect(parsePairFile(raw)).toEqual([
      { a: 'Alice has a cat', b: 'Alice owns a cat' },
      { label: 'same-fact', a: 'x', b: 'y', expect: 'match' },
      { label: 'different', a: 'x', b: 'z', expect: 'below' },
    ]);
  });

  it('rejects invalid JSON with UsageError', () => {
    expect(() => parsePairFile('{not-json')).toThrow(UsageError);
  });

  it('rejects non-array root values with UsageError', () => {
    expect(() => parsePairFile('{}')).toThrow(UsageError);
    expect(() => parsePairFile('"hello"')).toThrow(UsageError);
    expect(() => parsePairFile('null')).toThrow(UsageError);
  });

  it('rejects an empty array with UsageError', () => {
    expect(() => parsePairFile('[]')).toThrow(UsageError);
  });

  it('rejects non-plain-object elements (null, primitive, nested array)', () => {
    expect(() => parsePairFile('[null]')).toThrow(UsageError);
    expect(() => parsePairFile('["pair"]')).toThrow(UsageError);
    expect(() => parsePairFile('[["a", "b"]]')).toThrow(UsageError);
  });

  it('rejects missing, non-string, empty, or whitespace-only a or b', () => {
    expect(() => parsePairFile('[{"b": "ok"}]')).toThrow(UsageError);
    expect(() => parsePairFile('[{"a": "ok"}]')).toThrow(UsageError);
    expect(() => parsePairFile('[{"a": 1, "b": "ok"}]')).toThrow(UsageError);
    expect(() => parsePairFile('[{"a": "", "b": "ok"}]')).toThrow(UsageError);
    expect(() => parsePairFile('[{"a": "   ", "b": "ok"}]')).toThrow(UsageError);
    expect(() => parsePairFile('[{"a": "ok", "b": ""}]')).toThrow(UsageError);
    expect(() => parsePairFile('[{"a": "ok", "b": "  \t "}]')).toThrow(UsageError);
  });

  it('rejects non-string label when defined', () => {
    expect(() => parsePairFile('[{"label": 42, "a": "x", "b": "y"}]')).toThrow(UsageError);
    expect(() => parsePairFile('[{"label": null, "a": "x", "b": "y"}]')).toThrow(UsageError);
  });

  it('rejects expect values other than match or below', () => {
    expect(() => parsePairFile('[{"a": "x", "b": "y", "expect": "above"}]')).toThrow(UsageError);
    expect(() => parsePairFile('[{"a": "x", "b": "y", "expect": null}]')).toThrow(UsageError);
  });
});

describe('scoreCosinePairs', () => {
  it('treats exact threshold boundary (cosine === threshold) as matched', async () => {
    const exactProvider: EmbeddingProvider = {
      getEmbedding: vi.fn(async (text: string) =>
        text === 'a' ? Float32Array.from([1, 0]) : Float32Array.from([0.8, 0.6])
      ),
      cosineSimilarity: () => FACT_EQUIVALENCE_THRESHOLD,
    };

    const results = await scoreCosinePairs(
      [
        { label: 'boundary-match', a: 'a', b: 'b', expect: 'match' },
        { label: 'boundary-below', a: 'a', b: 'b', expect: 'below' },
      ],
      exactProvider
    );

    expect(results[0]).toMatchObject({
      label: 'boundary-match',
      cosine: FACT_EQUIVALENCE_THRESHOLD,
      threshold: FACT_EQUIVALENCE_THRESHOLD,
      matched: true,
      expect: 'match',
      ok: true,
    });
    expect(results[1]).toMatchObject({
      label: 'boundary-below',
      cosine: FACT_EQUIVALENCE_THRESHOLD,
      threshold: FACT_EQUIVALENCE_THRESHOLD,
      matched: true,
      expect: 'below',
      ok: false,
    });
  });

  it('evaluates match, below, and omitted expect correctly below threshold', async () => {
    const provider = makeFakeProvider({
      x: [1, 0],
      y: [0, 1],
    });

    const results = await scoreCosinePairs(
      [
        { a: 'x', b: 'y', expect: 'below' },
        { a: 'x', b: 'y', expect: 'match' },
        { a: 'x', b: 'y' },
      ],
      provider,
      0.8
    );

    expect(results[0].matched).toBe(false);
    expect(results[0].ok).toBe(true);
    expect(results[1].matched).toBe(false);
    expect(results[1].ok).toBe(false);
    expect(results[2].matched).toBe(false);
    expect(results[2].ok).toBe(true);
    expect(results[2].expect).toBeUndefined();
  });

  it('defaults label to "a <-> b" when omitted, empty, or whitespace-only', async () => {
    const provider = makeFakeProvider({ a: [1, 0], b: [1, 0] });

    const results = await scoreCosinePairs(
      [
        { a: 'a', b: 'b' },
        { label: '', a: 'a', b: 'b' },
        { label: '   ', a: 'a', b: 'b' },
        { label: 'explicit-label', a: 'a', b: 'b' },
      ],
      provider
    );

    expect(results.map(r => r.label)).toEqual(['a <-> b', 'a <-> b', 'a <-> b', 'explicit-label']);
  });

  it('deduplicates unique strings and calls getEmbedding once per unique input', async () => {
    const provider = makeFakeProvider({
      s1: [1, 0, 0],
      s2: [0.9, 0.1, 0],
      s3: [0, 1, 0],
    });

    await scoreCosinePairs(
      [
        { a: 's1', b: 's2' },
        { a: 's2', b: 's3' },
        { a: 's1', b: 's1' },
      ],
      provider
    );

    expect(provider.getEmbedding).toHaveBeenCalledTimes(3);
    expect(provider.getEmbedding.mock.calls.map(c => c[0])).toEqual(['s1', 's2', 's3']);
  });

  it('throws a clear Error when getEmbedding returns undefined', async () => {
    const provider = makeFakeProvider({ present: [1, 0] });

    await expect(scoreCosinePairs([{ a: 'present', b: 'missing' }], provider)).rejects.toThrow(
      /embedding/i
    );
  });

  it('throws UsageError for invalid threshold values', async () => {
    const provider = makeFakeProvider({ a: [1, 0], b: [1, 0] });

    for (const bad of [0, -0.5, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(scoreCosinePairs([{ a: 'a', b: 'b' }], provider, bad)).rejects.toThrow(
        UsageError
      );
    }
  });
});

describe('runEvalCosine', () => {
  let priorExitCode: typeof process.exitCode;
  let tempDir: string | undefined;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    priorExitCode = process.exitCode;
    process.exitCode = undefined;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = priorExitCode;
    logSpy.mockRestore();
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('scores a positional pair and prints formatted output with summary', async () => {
    const provider = makeFakeProvider({
      'Alice has a cat': [1, 0],
      'Alice owns a cat': [1, 0],
    });

    const results = await runEvalCosine({
      a: 'Alice has a cat',
      b: 'Alice owns a cat',
      embeddings: provider,
    });

    expect(results).toHaveLength(1);
    expect(process.exitCode).toBeUndefined();
    expect(logSpy).toHaveBeenNthCalledWith(
      1,
      'ok   | 1.0000 | >=0.80 | Alice has a cat <-> Alice owns a cat'
    );
    expect(logSpy).toHaveBeenNthCalledWith(2, 'Total: 1, Failed: 0, Threshold: 0.80');
  });

  it('reads --file, formats FAIL lines, and sets process.exitCode = 1 on failure', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'eval-cosine-'));
    const filePath = join(tempDir, 'pairs.json');
    writeFileSync(
      filePath,
      JSON.stringify([
        { label: 'should-be-below', a: 'same-a', b: 'same-b', expect: 'below' },
        { label: 'should-match', a: 'same-a', b: 'ortho', expect: 'match' },
        { label: 'passes-below', a: 'same-a', b: 'ortho', expect: 'below' },
      ])
    );

    const provider = makeFakeProvider({
      'same-a': [1, 0],
      'same-b': [1, 0],
      ortho: [0, 1],
    });

    const results = await runEvalCosine({
      file: filePath,
      embeddings: provider,
    });

    expect(results).toHaveLength(3);
    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenNthCalledWith(1, 'FAIL | 1.0000 | >=0.80 | should-be-below');
    expect(logSpy).toHaveBeenNthCalledWith(2, 'FAIL | 0.0000 | < 0.80 | should-match');
    expect(logSpy).toHaveBeenNthCalledWith(3, 'ok   | 0.0000 | < 0.80 | passes-below');
    expect(logSpy).toHaveBeenNthCalledWith(4, 'Total: 3, Failed: 2, Threshold: 0.80');
  });

  it('reads --stdin from fd 0, scores pairs, and sets process.exitCode = 1 on failure', async () => {
    mockReadStdin.mockReturnValueOnce(
      JSON.stringify([
        { label: 'stdin-match', a: 'same-a', b: 'same-b', expect: 'match' },
        { label: 'stdin-fail', a: 'same-a', b: 'ortho', expect: 'match' },
      ])
    );

    const provider = makeFakeProvider({
      'same-a': [1, 0],
      'same-b': [1, 0],
      ortho: [0, 1],
    });

    const results = await runEvalCosine({
      stdin: true,
      embeddings: provider,
    });

    expect(mockReadStdin).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(2);
    expect(results[0].ok).toBe(true);
    expect(results[1].ok).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenNthCalledWith(1, 'ok   | 1.0000 | >=0.80 | stdin-match');
    expect(logSpy).toHaveBeenNthCalledWith(2, 'FAIL | 0.0000 | < 0.80 | stdin-fail');
    expect(logSpy).toHaveBeenNthCalledWith(3, 'Total: 2, Failed: 1, Threshold: 0.80');
  });

  it('reads --stdin without setting process.exitCode when all pairs pass', async () => {
    mockReadStdin.mockReturnValueOnce(
      JSON.stringify([{ label: 'stdin-pass', a: 'same-a', b: 'same-b', expect: 'match' }])
    );

    const provider = makeFakeProvider({
      'same-a': [1, 0],
      'same-b': [1, 0],
    });

    const results = await runEvalCosine({
      stdin: true,
      embeddings: provider,
    });

    expect(mockReadStdin).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('treats --file "-" as a literal path rather than stdin', async () => {
    mockReadStdin.mockReturnValue(JSON.stringify([{ a: 'same-a', b: 'same-b' }]));
    const provider = makeFakeProvider({ 'same-a': [1, 0], 'same-b': [1, 0] });

    await expect(runEvalCosine({ file: '-', embeddings: provider })).rejects.toThrow(/ENOENT/);
    expect(mockReadStdin).not.toHaveBeenCalled();
  });

  it('rejects --stdin combined with positional arguments or --file with UsageError', async () => {
    mockReadStdin.mockReturnValue(JSON.stringify([{ a: 'a', b: 'b' }]));
    const provider = makeFakeProvider({ a: [1, 0], b: [1, 0] });

    for (const opts of [
      { a: 'a', b: 'b', stdin: true, embeddings: provider },
      { a: 'a', stdin: true, embeddings: provider },
      { b: 'b', stdin: true, embeddings: provider },
      { file: 'pairs.json', stdin: true, embeddings: provider },
      { a: 'a', b: 'b', file: 'pairs.json', stdin: true, embeddings: provider },
    ]) {
      await expect(runEvalCosine(opts)).rejects.toThrow(UsageError);
      await expect(runEvalCosine(opts)).rejects.toThrow(/only one input mode/i);
    }
    await expect(runEvalCosine({ stdin: false, embeddings: provider })).rejects.toThrow(UsageError);
    expect(mockReadStdin).not.toHaveBeenCalled();
  });

  it('emits structured JSON when json: true is set', async () => {
    const provider = makeFakeProvider({ a: [1, 0], b: [0, 1] });

    await runEvalCosine({
      a: 'a',
      b: 'b',
      threshold: 0.75,
      json: true,
      embeddings: provider,
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
      threshold: number;
      total: number;
      failed: number;
      results: unknown[];
    };
    expect(payload).toEqual({
      threshold: 0.75,
      total: 1,
      failed: 0,
      results: [
        {
          label: 'a <-> b',
          a: 'a',
          b: 'b',
          cosine: 0,
          threshold: 0.75,
          matched: false,
          ok: true,
        },
      ],
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('rejects conflicting, partial, missing, or empty input modes with UsageError', async () => {
    const provider = makeFakeProvider({ a: [1, 0], b: [1, 0] });

    await expect(runEvalCosine({ embeddings: provider })).rejects.toThrow(UsageError);
    await expect(runEvalCosine({ a: 'a', embeddings: provider })).rejects.toThrow(UsageError);
    await expect(runEvalCosine({ b: 'b', embeddings: provider })).rejects.toThrow(UsageError);
    await expect(
      runEvalCosine({ a: 'a', b: 'b', file: 'pairs.json', embeddings: provider })
    ).rejects.toThrow(UsageError);
    await expect(
      runEvalCosine({ a: 'a', file: 'pairs.json', embeddings: provider })
    ).rejects.toThrow(UsageError);
    await expect(runEvalCosine({ a: '   ', b: 'b', embeddings: provider })).rejects.toThrow(
      UsageError
    );
    await expect(runEvalCosine({ file: '   ', embeddings: provider })).rejects.toThrow(UsageError);
    await expect(
      runEvalCosine({ a: 'a', b: 'b', threshold: 0, embeddings: provider })
    ).rejects.toThrow(UsageError);
  });

  it('initializes and shuts down LocalEmbeddingService when embeddings are omitted', async () => {
    mockInitialize.mockResolvedValue(true);
    mockShutdown.mockResolvedValue(undefined);
    mockGetEmbedding.mockResolvedValue(Float32Array.from([1, 0]));
    mockCosineSimilarity.mockReturnValue(0.95);

    const results = await runEvalCosine({ a: 'first', b: 'second' });

    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(mockShutdown).toHaveBeenCalledTimes(1);
    expect(results[0].cosine).toBe(0.95);
  });

  it('throws and shuts down LocalEmbeddingService when initialize returns false', async () => {
    mockInitialize.mockResolvedValue(false);
    mockShutdown.mockResolvedValue(undefined);

    await expect(runEvalCosine({ a: 'first', b: 'second' })).rejects.toThrow(
      /failed to initialize/i
    );
    expect(mockShutdown).toHaveBeenCalledTimes(1);
  });
});
