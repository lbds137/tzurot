import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assertResumeMatchesManifest, turnSliceHash, writeManifest } from './manifest.js';
import type { SavedTurn } from './types.js';

let workDir: string;
let runDir: string;

function makeTurn(requestId: string, marker = 'original'): SavedTurn {
  return {
    id: `id-${requestId}`,
    requestId,
    createdAt: new Date().toISOString(),
    personalityId: null,
    channelId: null,
    guildId: null,
    model: 'glm-5.3',
    provider: 'zai-coding',
    durationMs: 1000,
    data: {
      assembledPrompt: { messages: [{ role: 'system', content: `system ${marker}` }] },
      meta: { requestId },
    },
  };
}

const TURNS = [makeTurn('req-1'), makeTurn('req-2')];

function writeSample(content: string): void {
  writeFileSync(join(workDir, 'sample.json'), content);
}

function writeVariants(content: string): void {
  writeFileSync(join(workDir, 'variants.json'), content);
}

function startRun(
  inputs: { samplePath?: string; variantsPath?: string; model?: string } = {}
): void {
  writeManifest({
    runDir,
    options: {
      samplePath: inputs.samplePath ?? join(workDir, 'sample.json'),
      variantsPath: inputs.variantsPath,
      model: inputs.model,
    },
    label: 'm',
    arms: ['base', 'base2'],
    repeats: 1,
    turns: TURNS,
  });
}

function readManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf-8')) as Record<
    string,
    unknown
  >;
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-manifest-'));
  runDir = join(workDir, 'run-m');
  mkdirSync(runDir, { recursive: true });
  writeSample(JSON.stringify({ savedAt: '2026-01-01T00:00:00.000Z', turns: TURNS }));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('writeManifest', () => {
  it('records the consumed turns hash + count and a 16-hex variants hash, mode 0600', () => {
    writeVariants(JSON.stringify({ variants: [] }));
    startRun({ variantsPath: join(workDir, 'variants.json'), model: 'glm-5.4' });
    const manifest = readManifest();
    expect(manifest.sampleTurnsHash).toBe(turnSliceHash(TURNS));
    expect(manifest.sampleTurnsCount).toBe(2);
    expect(manifest.variantsHash).toMatch(/^[0-9a-f]{16}$/);
    expect(manifest.modelOverride).toBe('glm-5.4');
    expect(statSync(join(runDir, 'manifest.json')).mode & 0o777).toBe(0o600);
  });

  it('leaves variantsHash null without a variants file', () => {
    startRun();
    expect(readManifest().variantsHash).toBeNull();
  });
});

describe('assertResumeMatchesManifest', () => {
  it('passes with identical inputs', () => {
    startRun();
    expect(() =>
      assertResumeMatchesManifest(runDir, { samplePath: join(workDir, 'sample.json') }, 1, TURNS)
    ).not.toThrow();
  });

  it('fails loudly when no manifest exists', () => {
    expect(() =>
      assertResumeMatchesManifest(runDir, { samplePath: join(workDir, 'sample.json') }, 1, TURNS)
    ).toThrow(/no manifest.json/);
  });

  it('refuses a different --model / --repeats / --limit, naming the flag', () => {
    startRun();
    expect(() =>
      assertResumeMatchesManifest(
        runDir,
        { samplePath: join(workDir, 'sample.json'), model: 'glm-5.4' },
        1,
        TURNS
      )
    ).toThrow(/--model/);
    expect(() =>
      assertResumeMatchesManifest(runDir, { samplePath: join(workDir, 'sample.json') }, 2, TURNS)
    ).toThrow(/--repeats/);
    expect(() =>
      assertResumeMatchesManifest(
        runDir,
        { samplePath: join(workDir, 'sample.json'), limit: 1 },
        1,
        TURNS
      )
    ).toThrow(/--limit/);
  });

  it('refuses when a CONSUMED turn was edited at the same sample path', () => {
    startRun();
    const edited = [makeTurn('req-1', 'edited'), makeTurn('req-2')];
    expect(() =>
      assertResumeMatchesManifest(runDir, { samplePath: join(workDir, 'sample.json') }, 1, edited)
    ).toThrow(/--sample content changed/);
  });

  it('tolerates turns APPENDED to the sample (the grow-and-resume workflow)', () => {
    startRun();
    const grown = [...TURNS, makeTurn('req-3')];
    expect(() =>
      assertResumeMatchesManifest(runDir, { samplePath: join(workDir, 'sample.json') }, 1, grown)
    ).not.toThrow();
  });

  it('refuses when a consumed turn was REMOVED from the sample', () => {
    startRun();
    const removed = [makeTurn('req-1')];
    expect(() =>
      assertResumeMatchesManifest(runDir, { samplePath: join(workDir, 'sample.json') }, 1, removed)
    ).toThrow(/--sample content changed/);
  });

  it('refuses an edited variants file at the same path', () => {
    writeVariants(JSON.stringify({ variants: [] }));
    startRun({ variantsPath: join(workDir, 'variants.json') });
    writeVariants(JSON.stringify({ variants: [{ name: 'extra', edits: [] }] }));
    expect(() =>
      assertResumeMatchesManifest(
        runDir,
        {
          samplePath: join(workDir, 'sample.json'),
          variantsPath: join(workDir, 'variants.json'),
        },
        1,
        TURNS
      )
    ).toThrow(/--variants content changed/);
  });

  it('a manifest that recorded no hash (pre-hash shape) is not refused', () => {
    // Old manifests carry no sampleTurnsHash — un-verifiable, not mismatches.
    writeFileSync(
      join(runDir, 'manifest.json'),
      JSON.stringify({
        label: 'm',
        samplePath: join(workDir, 'sample.json'),
        variantsPath: null,
        modelOverride: null,
        repeats: 1,
        limit: null,
      })
    );
    expect(() =>
      assertResumeMatchesManifest(runDir, { samplePath: join(workDir, 'sample.json') }, 1, TURNS)
    ).not.toThrow();
  });
});
