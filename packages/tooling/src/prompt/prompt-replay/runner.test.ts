import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runReplay, runDirFor, buildPlan, interleavePlan } from './runner.js';
import type { CallParams, ReplayClient } from './client.js';
import type { CallResult, SampleFile, SavedTurn, VariantsFile } from './types.js';

function makeTurn(requestId: string): SavedTurn {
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
      assembledPrompt: {
        messages: [
          { role: 'system', content: 'You are LILITH, the OLD VOICE lives here' },
          { role: 'user', content: 'the trigger turn' },
        ],
        systemPromptSections: [
          {
            id: 'system_identity',
            tier: 'S1',
            chars: 'You are LILITH, the OLD VOICE lives here'.length,
            offset: 0,
          },
        ],
        totalTokenEstimate: 42,
      },
      llmConfig: {
        model: 'glm-5.3',
        provider: 'zai-coding',
        temperature: 1,
        topP: 0.95,
        allParams: { thinking: { type: 'enabled' }, minP: 0.1 },
      },
      meta: { requestId },
    },
  };
}

function makeSample(turns: SavedTurn[]): SampleFile {
  return { savedAt: new Date().toISOString(), env: 'dev', days: 7, turns };
}

const VARIANTS: VariantsFile = {
  variants: [
    {
      name: 'calm',
      edits: [
        {
          kind: 'replace-in-section',
          section: 'system_identity',
          find: 'OLD VOICE',
          replacement: 'NEW VOICE',
        },
      ],
    },
  ],
};

let workDir: string;
let samplePath: string;
let variantsPath: string;
let runRoot: string;

const OK: Omit<CallResult, 'ok'> = {
  content: 'REPLY',
  ms: 5,
  usage: { prompt_tokens: 10, completion_tokens: 5 },
};

function makeClient(): ReplayClient & { calls: { params: CallParams; messages: unknown }[] } {
  const calls: { params: CallParams; messages: unknown }[] = [];
  const fn = vi.fn(async (params: CallParams, messages: unknown) => {
    calls.push({ params, messages });
    return { ok: true, ...OK };
  });
  return { call: fn as unknown as ReplayClient['call'], calls };
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'prompt-replay-run-'));
  runRoot = workDir;
  mkdirSync(join(workDir, 'reports'), { recursive: true });
  samplePath = join(workDir, 'sample.json');
  variantsPath = join(workDir, 'variants.json');
  writeFileSync(samplePath, JSON.stringify(makeSample([makeTurn('req-1'), makeTurn('req-2')])));
  writeFileSync(variantsPath, JSON.stringify(VARIANTS));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workDir, { recursive: true, force: true });
});

describe('runReplay doubled base + variants', () => {
  it('issues 2 base calls per turn plus variants × repeats — 2 turns × (2+1) = 6 calls', async () => {
    const client = makeClient();
    await runReplay({ samplePath, variantsPath, label: 'v1', client, outRoot: runRoot });
    expect(client.calls).toHaveLength(6);
    // Base arms replay the logged messages EXACTLY: no variant text present.
    const basePayload = client.calls[0].messages as { content: string }[];
    expect(basePayload[0].content).toContain('OLD VOICE');
    expect(basePayload[0].content).not.toContain('NEW VOICE');
    // Variant arm carries the edit (per-turn arm order: base, base2, variant).
    const variantPayload = client.calls[2].messages as { content: string }[];
    expect(variantPayload[0].content).toContain('NEW VOICE');
    // Doubled base: base and base2 get IDENTICAL messages.
    expect(JSON.stringify(client.calls[0].messages)).toBe(JSON.stringify(client.calls[1].messages));
  });

  it('uses the turn’s own llmConfig params, preserving allParams.thinking', async () => {
    const client = makeClient();
    await runReplay({ samplePath, label: 'v2', client, outRoot: runRoot });
    expect(client.calls[0].params).toMatchObject({
      model: 'glm-5.3',
      temperature: 1,
      topP: 0.95,
      thinking: { type: 'enabled' },
    });
    // allParams entries outside the spec’s param set are NOT sent (minP dropped).
    expect(client.calls[0].params).not.toHaveProperty('minP');
  });

  it('--model overrides every arm’s model', async () => {
    const client = makeClient();
    await runReplay({ samplePath, label: 'v3', model: 'glm-5.4', client, outRoot: runRoot });
    expect(client.calls.every(c => c.params.model === 'glm-5.4')).toBe(true);
  });
});

describe('runReplay dry-run', () => {
  it('prints call count + per-arm estimates and makes ZERO client calls', async () => {
    const client = makeClient();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => void lines.push(args.map(a => String(a)).join(' '))
    );
    await runReplay({
      samplePath,
      variantsPath,
      label: 'dry',
      dryRun: true,
      client,
      outRoot: runRoot,
    });
    expect(client.calls).toHaveLength(0);
    expect(lines.some(line => line.includes('total calls: 6'))).toBe(true);
    expect(lines.some(line => line.includes('arm base:') && line.includes('84'))).toBe(true); // 42 × 2 turns
    expect(lines.some(line => line.includes('arm variant:calm'))).toBe(true);
  });

  it('a length-changing variant arm estimates from the EDITED messages, not the logged base value', async () => {
    // The logged totalTokenEstimate (42/turn) describes the base prompt; a
    // variant appending 800 chars must push its arm's estimate above it.
    const bigVariantsPath = join(workDir, 'big-variants.json');
    writeFileSync(
      bigVariantsPath,
      JSON.stringify({
        variants: [{ name: 'big', edits: [{ kind: 'append-system', text: 'X'.repeat(800) }] }],
      })
    );
    const client = makeClient();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => void lines.push(args.map(a => String(a)).join(' '))
    );
    await runReplay({
      samplePath,
      variantsPath: bigVariantsPath,
      label: 'dry-big',
      dryRun: true,
      client,
      outRoot: runRoot,
    });
    expect(client.calls).toHaveLength(0);
    // Edited arm: logged 42 + (ceil(858/4)=215 − ceil(56/4)=14) = 243 per turn
    // × 2 turns = 486 — the logged baseline plus the edit's own chars/4 delta,
    // so the arm reads against base's 84 instead of mixing two estimators
    // (the old chars/4-only estimate printed 430).
    expect(lines.some(line => line.includes('arm variant:big:') && line.includes('486'))).toBe(
      true
    );
    expect(lines.some(line => line.includes('arm base:') && line.includes('84'))).toBe(true);
  });
});

describe('runReplay preflight', () => {
  it('a missing edit target fails loudly with NO client calls', async () => {
    const badVariantsPath = join(workDir, 'bad-variants.json');
    writeFileSync(
      badVariantsPath,
      JSON.stringify({
        variants: [
          {
            name: 'bad',
            edits: [
              {
                kind: 'replace-in-section',
                section: 'system_identity',
                find: 'ABSENT',
                replacement: 'X',
              },
            ],
          },
        ],
      })
    );
    const client = makeClient();
    await expect(
      runReplay({
        samplePath,
        variantsPath: badVariantsPath,
        label: 'bad',
        client,
        outRoot: runRoot,
      })
    ).rejects.toThrow(/ABSENT/);
    expect(client.calls).toHaveLength(0);
  });

  it('a variant name outside the --label charset is refused before any spend', async () => {
    const badNamePath = join(workDir, 'bad-name-variants.json');
    writeFileSync(
      badNamePath,
      JSON.stringify({
        variants: [{ name: 'bad/name', edits: [{ kind: 'append-system', text: 'x' }] }],
      })
    );
    const client = makeClient();
    await expect(
      runReplay({
        samplePath,
        variantsPath: badNamePath,
        label: 'vname',
        client,
        outRoot: runRoot,
      })
    ).rejects.toThrow(/variant name/);
    expect(client.calls).toHaveLength(0);
  });

  it('duplicate variant names are refused before any spend', async () => {
    const dupePath = join(workDir, 'dupe-variants.json');
    writeFileSync(
      dupePath,
      JSON.stringify({
        variants: [
          { name: 'twin', edits: [{ kind: 'append-system', text: 'x' }] },
          { name: 'twin', edits: [{ kind: 'append-system', text: 'y' }] },
        ],
      })
    );
    const client = makeClient();
    await expect(
      runReplay({
        samplePath,
        variantsPath: dupePath,
        label: 'dupe',
        client,
        outRoot: runRoot,
      })
    ).rejects.toThrow(/duplicate variant name/);
    expect(client.calls).toHaveLength(0);
  });
});

describe('runReplay resume', () => {
  it('pre-seeded rows are skipped; only the remainder calls the client', async () => {
    // Seed the run dir with a COMPLETED first run.
    const client = makeClient();
    await runReplay({ samplePath, variantsPath, label: 'r1', client, outRoot: runRoot });
    expect(client.calls).toHaveLength(6);
    // Then grow the sample with a NEW turn and resume: only the new turn's
    // 3 keys (base, base2, variant) are missing, so exactly 3 calls.
    const sample = JSON.parse(readFileSync(samplePath, 'utf-8')) as SampleFile;
    sample.turns.push(makeTurn('req-3'));
    writeFileSync(samplePath, JSON.stringify(sample));

    const client2 = makeClient();
    await runReplay({
      samplePath,
      variantsPath,
      label: 'r1',
      resume: true,
      client: client2,
      outRoot: runRoot,
    });
    expect(client2.calls).toHaveLength(3);
    const baseFile = join(runRoot, 'reports', 'prompt-replay', 'run-r1', 'base.jsonl');
    const keys = readFileSync(baseFile, 'utf-8')
      .trim()
      .split('\n')
      .map(l => (JSON.parse(l) as { key: string }).key);
    expect(keys.filter(k => k === '0:base:0')).toHaveLength(1);
    expect(keys).toContain('2:base:0');
  });

  it('refuses to append to an existing run dir without --resume', async () => {
    await runReplay({ samplePath, label: 'r2', client: makeClient(), outRoot: runRoot });
    await expect(
      runReplay({ samplePath, label: 'r2', client: makeClient(), outRoot: runRoot })
    ).rejects.toThrow(/--resume/);
  });

  it('the guard counts FAILED rows too — a run dir of only failures still refuses without --resume', async () => {
    const failing: ReplayClient = {
      call: vi.fn(async () => ({ ok: false, status: 500, error: 'http' })),
    };
    await runReplay({
      samplePath,
      variantsPath,
      label: 'g1',
      client: failing,
      outRoot: runRoot,
      sleepFn: async () => undefined,
    });
    const client2 = makeClient();
    await expect(
      runReplay({ samplePath, variantsPath, label: 'g1', client: client2, outRoot: runRoot })
    ).rejects.toThrow(/--resume/);
    expect(client2.calls).toHaveLength(0);
  });

  it('--resume refuses when the variants file CONTENT changed at the same path', async () => {
    await runReplay({
      samplePath,
      variantsPath,
      label: 'h1',
      client: makeClient(),
      outRoot: runRoot,
    });
    // Same path, different contents: the path-only manifest check would pass
    // and resume would append rows generated from a DIFFERENT variants file.
    writeFileSync(
      variantsPath,
      JSON.stringify({
        variants: [
          ...VARIANTS.variants,
          { name: 'extra', edits: [{ kind: 'append-system', text: 'x' }] },
        ],
      })
    );
    const client2 = makeClient();
    await expect(
      runReplay({
        samplePath,
        variantsPath,
        label: 'h1',
        resume: true,
        client: client2,
        outRoot: runRoot,
      })
    ).rejects.toThrow(/--variants content changed/);
    expect(client2.calls).toHaveLength(0);
  });

  it('the refused re-run leaves the original manifest untouched (guard runs before the rewrite)', async () => {
    await runReplay({
      samplePath,
      variantsPath,
      label: 'm1',
      client: makeClient(),
      outRoot: runRoot,
    });
    const manifestPath = join(runRoot, 'reports', 'prompt-replay', 'run-m1', 'manifest.json');
    const before = readFileSync(manifestPath, 'utf-8');
    await expect(
      runReplay({ samplePath, variantsPath, label: 'm1', client: makeClient(), outRoot: runRoot })
    ).rejects.toThrow(/--resume/);
    // startedAt would differ if the manifest had been rewritten before the guard.
    expect(readFileSync(manifestPath, 'utf-8')).toBe(before);
  });

  it('--resume with a different sample path refuses before any runner work', async () => {
    await runReplay({
      samplePath,
      variantsPath,
      label: 'r3',
      client: makeClient(),
      outRoot: runRoot,
    });
    const otherSample = join(workDir, 'other-sample.json');
    writeFileSync(otherSample, readFileSync(samplePath, 'utf-8'));
    const client2 = makeClient();
    await expect(
      runReplay({
        samplePath: otherSample,
        variantsPath,
        label: 'r3',
        resume: true,
        client: client2,
        outRoot: runRoot,
      })
    ).rejects.toThrow(/--resume refused/);
    expect(client2.calls).toHaveLength(0);
  });

  it('--resume with a different --model / --repeats / --limit refuses before any client call', async () => {
    await runReplay({
      samplePath,
      variantsPath,
      label: 'r4',
      client: makeClient(),
      outRoot: runRoot,
    });
    for (const mismatch of [{ model: 'glm-5.4' }, { repeats: 2 }, { limit: 1 }]) {
      const client2 = makeClient();
      await expect(
        runReplay({
          samplePath,
          variantsPath,
          label: 'r4',
          resume: true,
          client: client2,
          outRoot: runRoot,
          ...mismatch,
        })
      ).rejects.toThrow(/--resume refused/);
      expect(client2.calls).toHaveLength(0);
    }
  });

  it('a failed cell re-runs on resume — only ok:true rows count toward completed keys', async () => {
    const failing: ReplayClient = {
      call: vi.fn(async () => ({ ok: false, status: 500, error: 'http' })),
    };
    await runReplay({
      samplePath,
      variantsPath,
      label: 'f1',
      client: failing,
      outRoot: runRoot,
      sleepFn: async () => undefined,
    });
    const client2 = makeClient();
    await runReplay({
      samplePath,
      variantsPath,
      label: 'f1',
      resume: true,
      client: client2,
      outRoot: runRoot,
    });
    // Every cell failed in the first pass, so ALL 6 re-run — and score picks
    // the later success rows up (loadArmRows filters ok rows, Map last-wins
    // per pair key).
    expect(client2.calls).toHaveLength(6);
  });

  it('a truncated trailing JSONL row is skipped with one warn and the intact rows still resume', async () => {
    const client = makeClient();
    await runReplay({ samplePath, variantsPath, label: 't1', client, outRoot: runRoot });
    const baseFile = join(runRoot, 'reports', 'prompt-replay', 'run-t1', 'base.jsonl');
    const lines = readFileSync(baseFile, 'utf-8').trim().split('\n');
    // Kill the second row mid-write (rows: '0:base:0', '1:base:0').
    writeFileSync(baseFile, `${lines[0]}\n${(lines[1] ?? '').slice(0, 20)}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client2 = makeClient();
    await runReplay({
      samplePath,
      variantsPath,
      label: 't1',
      resume: true,
      client: client2,
      outRoot: runRoot,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    // Turn 1's base cell lost its row to truncation and re-ran; turn 0's row
    // survived, and base2/variant files were intact, so nothing else re-ran.
    expect(client2.calls).toHaveLength(1);
    expect(client2.calls[0]?.messages).toBeDefined();
  });

  it('a resume repairs the truncated tail before appending — the file re-parses whole, and a second resume too', async () => {
    const client = makeClient();
    await runReplay({ samplePath, variantsPath, label: 't2', client, outRoot: runRoot });
    const baseFile = join(runRoot, 'reports', 'prompt-replay', 'run-t2', 'base.jsonl');
    const lines = readFileSync(baseFile, 'utf-8').trim().split('\n');
    // Kill the second row mid-write: a partial `{` fragment with NO trailing
    // newline — the state a run killed mid-append leaves on disk. Without the
    // pre-append repair, the resume's row glues onto this fragment into one
    // malformed line (silently dropped as the tail, fatal mid-file after any
    // later append).
    writeFileSync(baseFile, `${lines[0]}\n{"key":"1:bas`);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client2 = makeClient();
    await runReplay({
      samplePath,
      variantsPath,
      label: 't2',
      resume: true,
      client: client2,
      outRoot: runRoot,
    });
    // Turn 1's base cell lost its row to truncation and re-ran (exactly one
    // call); the fragment was truncated, not glued onto — EVERY line parses
    // and the resumed row is present.
    expect(client2.calls).toHaveLength(1);
    expect(
      readFileSync(baseFile, 'utf-8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l) as { key: string })
        .map(r => r.key)
    ).toEqual(['0:base:0', '1:base:0']);

    // Resume AGAIN: nothing left to re-run, and the file still parses whole —
    // the repair did not leave a half-truncated state behind.
    const client3 = makeClient();
    await runReplay({
      samplePath,
      variantsPath,
      label: 't2',
      resume: true,
      client: client3,
      outRoot: runRoot,
    });
    expect(client3.calls).toHaveLength(0);
    expect(
      readFileSync(baseFile, 'utf-8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l) as { key: string })
        .map(r => r.key)
    ).toEqual(['0:base:0', '1:base:0']);
  });

  it('--resume refuses when --interleave differs from the manifest, in either direction', async () => {
    await runReplay({
      samplePath,
      variantsPath,
      label: 'il1',
      client: makeClient(),
      outRoot: runRoot,
    });
    const client2 = makeClient();
    await expect(
      runReplay({
        samplePath,
        variantsPath,
        label: 'il1',
        resume: true,
        interleave: true,
        client: client2,
        outRoot: runRoot,
      })
    ).rejects.toThrow(/--interleave/);
    expect(client2.calls).toHaveLength(0);

    await runReplay({
      samplePath,
      variantsPath,
      label: 'il2',
      interleave: true,
      client: makeClient(),
      outRoot: runRoot,
    });
    const client3 = makeClient();
    await expect(
      runReplay({
        samplePath,
        variantsPath,
        label: 'il2',
        resume: true,
        client: client3,
        outRoot: runRoot,
      })
    ).rejects.toThrow(/--interleave/);
    expect(client3.calls).toHaveLength(0);
  });

  it('a resume carries the original startedAt and records resumedAt after it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      await runReplay({
        samplePath,
        variantsPath,
        label: 's1',
        client: makeClient(),
        outRoot: runRoot,
      });
      const manifestPath = join(runRoot, 'reports', 'prompt-replay', 'run-s1', 'manifest.json');
      const fresh = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
        startedAt?: string;
        resumedAt?: string;
      };
      expect(fresh.startedAt).toBe('2026-01-01T00:00:00.000Z');
      // Fresh runs keep the pre-resume shape exactly — no resumedAt field.
      expect(fresh.resumedAt).toBeUndefined();

      vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));
      await runReplay({
        samplePath,
        variantsPath,
        label: 's1',
        resume: true,
        client: makeClient(),
        outRoot: runRoot,
      });
      const resumed = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
        startedAt?: string;
        resumedAt?: string;
      };
      // The rewrite must NOT stamp a fresh startedAt — the manifest keeps
      // recording when the run actually started.
      expect(resumed.startedAt).toBe('2026-01-01T00:00:00.000Z');
      expect(resumed.resumedAt).toBe('2026-01-01T00:05:00.000Z');
      expect(resumed.resumedAt?.localeCompare(resumed.startedAt ?? '')).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('runReplay retry', () => {
  it('retries once after a 30s sleep on a failed call and records the retry’s result', async () => {
    const sleeps: number[] = [];
    const attempts: CallResult[] = [
      { ok: false, status: 429, error: 'rate' },
      { ok: true, ...OK },
    ];
    let idx = 0;
    const client: ReplayClient = {
      call: vi.fn(async () => attempts[Math.min(idx++, attempts.length - 1)]),
    };
    await runReplay({
      samplePath,
      label: 'retry',
      limit: 1,
      client,
      outRoot: runRoot,
      sleepFn: async ms => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([30_000]);
    // entry 1 (base): fail then retry-ok; entry 2 (base2): ok first try.
    expect(client.call).toHaveBeenCalledTimes(3);
    const rows = readFileSync(
      join(runRoot, 'reports', 'prompt-replay', 'run-retry', 'base.jsonl'),
      'utf-8'
    )
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows.every(r => (r as { ok: boolean }).ok === true)).toBe(true);
  });

  it('a twice-failing call records an ok:false error row and keeps going', async () => {
    const client: ReplayClient = {
      call: vi.fn(async () => ({ ok: false, status: 500, error: 'http' })),
    };
    await runReplay({
      samplePath,
      label: 'fail',
      limit: 1,
      client,
      outRoot: runRoot,
      sleepFn: async () => undefined,
    });
    expect(client.call).toHaveBeenCalledTimes(4); // 2 arms × 2 attempts
    for (const armFile of ['base.jsonl', 'base2.jsonl']) {
      const rows = readFileSync(
        join(runRoot, 'reports', 'prompt-replay', 'run-fail', armFile),
        'utf-8'
      )
        .trim()
        .split('\n')
        .map(l => JSON.parse(l));
      // The failed entry still records an error row and the loop keeps going.
      expect(rows).toHaveLength(1);
      expect(rows.every(r => (r as { ok: boolean }).ok === false)).toBe(true);
    }
  });
});

describe('runReplay ordering', () => {
  it('default order is turn → arm → rep; --interleave is rep → turn → arm', async () => {
    const plan = buildPlan([makeTurn('a'), makeTurn('b')], VARIANTS.variants, 2);
    expect(plan.map(e => `${e.turnIdx}:${e.arm}:${e.rep}`).slice(0, 5)).toEqual([
      '0:base:0',
      '0:base2:0',
      '0:variant:calm:0',
      '0:base:1',
      '0:base2:1',
    ]);
    const interleaved = interleavePlan(plan, 2);
    expect(interleaved.map(e => `${e.turnIdx}:${e.arm}:${e.rep}`).slice(0, 4)).toEqual([
      '0:base:0',
      '0:base2:0',
      '0:variant:calm:0',
      '1:base:0',
    ]);
    expect(interleaved.at(-1)?.rep).toBe(1);
  });
});

describe('runReplay outputs', () => {
  it('writes mode-0600 jsonl + manifest under reports/, console prints carry no reply text', async () => {
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(
      (...args: unknown[]) => void printed.push(args.map(a => String(a)).join(' '))
    );
    const client = makeClient();
    await runReplay({ samplePath, variantsPath, label: 'out', client, outRoot: runRoot });
    const runDir = join(runRoot, 'reports', 'prompt-replay', 'run-out');
    for (const name of ['base.jsonl', 'base2.jsonl', 'variant__calm.jsonl', 'manifest.json']) {
      const file = join(runDir, name);
      expect(existsSync(file)).toBe(true);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const manifest = JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf-8')) as {
      arms: string[];
    };
    expect(manifest.arms).toEqual(['base', 'base2', 'variant:calm']);
    expect(printed.join('\n')).not.toContain('REPLY');
    expect(printed.join('\n')).not.toContain('the trigger turn');
  });

  it('rejects a label that escapes reports/', () => {
    expect(() => runDirFor('../escape')).toThrow(/--label/);
  });

  it('the run-dir leaf is 0700 even when it pre-exists looser (mkdir mode only covers created dirs)', async () => {
    const runDir = join(runRoot, 'reports', 'prompt-replay', 'run-perm');
    mkdirSync(runDir, { recursive: true, mode: 0o755 });
    expect(statSync(runDir).mode & 0o777).toBe(0o755);
    await runReplay({
      samplePath,
      variantsPath,
      label: 'perm',
      client: makeClient(),
      outRoot: runRoot,
    });
    expect(statSync(runDir).mode & 0o777).toBe(0o700);
  });
});
