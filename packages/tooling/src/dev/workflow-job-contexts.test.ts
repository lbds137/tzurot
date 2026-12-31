/**
 * Tests for the pure workflow-job → status-check-context expansion that
 * main-required-checks.ts builds its evaluation on.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { BOARD_ONLY_PROBE_JOB } from '../release/develop-ci.js';
import { parseWorkflowContexts, expandJobContexts } from './workflow-job-contexts.js';

describe('parseWorkflowContexts', () => {
  const FIXTURE =
    'name: CI\non:\n  push:\n    branches: [main]\n  workflow_dispatch: {}\njobs:\n' +
    '  fixup-check:\n    runs-on: ubuntu-latest\n  lint:\n    runs-on: ubuntu-latest\n' +
    '  unit-tests:\n    runs-on: ubuntu-latest\n';

  it('reads only the top-level jobs mapping keys, not a sibling like on/push', () => {
    const contexts = parseWorkflowContexts(FIXTURE);
    expect([...contexts.keys()]).toEqual(['fixup-check', 'lint', 'unit-tests']);
  });

  it('throws when the document has no jobs mapping', () => {
    expect(() => parseWorkflowContexts('name: CI\non: push\n')).toThrow();
  });

  it('throws on a document with no mapping at all', () => {
    expect(() => parseWorkflowContexts('[]')).toThrow();
  });

  it("the checked-out ci.yml's unit-tests/lint jobs expand to their live contexts", () => {
    const path = fileURLToPath(new URL('../../../../.github/workflows/ci.yml', import.meta.url));
    const contexts = parseWorkflowContexts(readFileSync(path, 'utf-8'));

    expect(contexts.get('unit-tests')).toEqual([
      'unit-tests (bot-client)',
      'unit-tests (ai-worker)',
      'unit-tests (api-gateway)',
      'unit-tests (website)',
      'unit-tests (tooling)',
      'unit-tests (packages)',
    ]);
    expect(contexts.get('lint')).toEqual(['lint']);
  });
});

describe('board-only gating pin (release:develop-ci probe and heavy jobs)', () => {
  interface PinnedJob {
    if?: string;
    needs?: string | string[];
    steps?: { if?: string }[];
  }
  const loadJobs = (): Record<string, PinnedJob> => {
    const path = fileURLToPath(new URL('../../../../.github/workflows/ci.yml', import.meta.url));
    return (parseYaml(readFileSync(path, 'utf-8')) as { jobs: Record<string, PinnedJob> }).jobs;
  };
  const needsChanges = (job: PinnedJob | undefined): boolean =>
    [job?.needs].flat().includes('changes');

  it('ci.yml keeps the probe job, gated on changes and its board_only output', () => {
    const probe = loadJobs()[BOARD_ONLY_PROBE_JOB];
    expect(probe).toBeDefined();
    expect(needsChanges(probe)).toBe(true);
    expect(String(probe?.if)).toContain('needs.changes.outputs.board_only');
  });

  it('the probe job has no name override, so its API display name equals its id', () => {
    expect(loadJobs()[BOARD_ONLY_PROBE_JOB]).not.toHaveProperty('name');
  });

  it.each([
    'build',
    'component-integration-tests',
    'mutation-tests',
    'hook-posix-parse',
    BOARD_ONLY_PROBE_JOB,
  ])('job-gated heavy job %s needs changes and its if references board_only', id => {
    const job = loadJobs()[id];
    expect(job).toBeDefined();
    expect(needsChanges(job)).toBe(true);
    expect(String(job?.if)).toContain('needs.changes.outputs.board_only');
  });

  it.each(['unit-tests', 'docker-build-smoke', 'voice-engine-tests'])(
    'step-gated job %s needs changes and every step if references board_only',
    id => {
      const job = loadJobs()[id];
      expect(job).toBeDefined();
      expect(needsChanges(job)).toBe(true);
      const steps = job?.steps ?? [];
      expect(steps.length).toBeGreaterThan(0);
      for (const step of steps) {
        expect(String(step.if)).toContain('needs.changes.outputs.board_only');
      }
    }
  );
});

describe('release-PR run pin (pull_request into main is a full run)', () => {
  interface PinnedStep {
    id?: string;
    if?: string;
    uses?: string;
  }
  interface PinnedWorkflow {
    on: { pull_request?: { branches?: string[] } };
    jobs: Record<string, { outputs?: Record<string, string>; steps?: PinnedStep[] }>;
  }
  const ciPath = fileURLToPath(new URL('../../../../.github/workflows/ci.yml', import.meta.url));
  const loadRaw = (): string => readFileSync(ciPath, 'utf-8');
  const load = (): PinnedWorkflow => parseYaml(loadRaw()) as PinnedWorkflow;
  const BARE_DISPATCH = "(github.event_name == 'workflow_dispatch' && !inputs.before)";

  it('ci.yml triggers on pull_request for base main only', () => {
    expect(load().on.pull_request?.branches).toEqual(['main']);
  });

  it('the changes job publishes run_all, true on pull_request and on a bare dispatch', () => {
    expect(load().jobs.changes?.outputs?.run_all).toBe(
      `\${{ github.event_name == 'pull_request' || ${BARE_DISPATCH} }}`
    );
  });

  it('the bare-dispatch expression appears only in the run_all output', () => {
    expect(loadRaw().split(BARE_DISPATCH).length - 1).toBe(1);
  });

  it.each(['voice-engine-tests', 'docker-build-smoke'])(
    'job %s skips paths-filter on pull_request and ORs run_all into every filter-gated step',
    id => {
      const steps = load().jobs[id]?.steps ?? [];
      const filter = steps.find(step => step.id === 'filter');
      expect(String(filter?.uses)).toContain('dorny/paths-filter');
      expect(String(filter?.if)).toContain("github.event_name != 'pull_request'");
      const gated = steps.filter(step => String(step.if).includes('steps.filter.outputs'));
      expect(gated.length).toBeGreaterThan(0);
      for (const step of gated) {
        expect(String(step.if)).toContain("needs.changes.outputs.run_all == 'true'");
      }
    }
  );
});

describe('expandJobContexts', () => {
  it('a no-matrix job with a literal name uses that name', () => {
    expect(expandJobContexts('lint-all', { name: 'Lint all' })).toEqual(['Lint all']);
  });

  it('a no-matrix job whose name is a non-matrix expression falls back to the job id', () => {
    expect(expandJobContexts('deploy', { name: '${{ github.ref }}' })).toEqual(['deploy']);
  });

  it('a no-matrix job with no name falls back to the job id', () => {
    expect(expandJobContexts('build', {})).toEqual(['build']);
  });

  it('a job whose value is not a plain object falls back to the job id', () => {
    expect(expandJobContexts('weird', 'not an object')).toEqual(['weird']);
  });

  it('expands an include-only matrix with a name template, in include order', () => {
    const job = {
      name: 'unit-tests (${{ matrix.cell }})',
      strategy: {
        matrix: {
          include: [
            { cell: 'a', filter: '--filter=a' },
            { cell: 'b', filter: '--filter=b' },
          ],
        },
      },
    };
    expect(expandJobContexts('unit-tests', job)).toEqual(['unit-tests (a)', 'unit-tests (b)']);
  });

  // The `<job id> (<values joined by ', '>)` shape is observed, not recalled: this repository's
  // PR check lists carry `docker-build-smoke (voice-engine, services/voice-engine)` and
  // `docker-build-smoke (website, ., --build-arg SITE_BRAND=rotzot, -rotzot)`, produced by
  // main's nameless include-only `docker-build-smoke` matrix, values in include-key order.
  it("expands a nameless include-only matrix using GitHub's default naming", () => {
    const job = {
      strategy: {
        matrix: {
          include: [
            { service: 'ai-worker', context: '.' },
            { service: 'website', context: '.', args: '--x' },
          ],
        },
      },
    };
    expect(expandJobContexts('docker-build-smoke', job)).toEqual([
      'docker-build-smoke (ai-worker, .)',
      'docker-build-smoke (website, ., --x)',
    ]);
  });

  it('expands plain axes as a cartesian product in axis-key order', () => {
    const job = { strategy: { matrix: { os: ['ubuntu', 'windows'], node: [20, 24] } } };
    expect(expandJobContexts('j', job)).toEqual([
      'j (ubuntu, 20)',
      'j (ubuntu, 24)',
      'j (windows, 20)',
      'j (windows, 24)',
    ]);
  });

  it('a name template referencing a key the entry lacks falls back to the job id for that entry', () => {
    const job = {
      name: 'unit-tests (${{ matrix.cell }})',
      strategy: { matrix: { include: [{ other: 'a' }] } },
    };
    expect(expandJobContexts('unit-tests', job)).toEqual(['unit-tests']);
  });

  it('a name template leaving a non-matrix expression after substitution falls back to the job id', () => {
    const job = {
      name: 'unit-tests (${{ matrix.cell }}) ${{ github.sha }}',
      strategy: { matrix: { include: [{ cell: 'a' }] } },
    };
    expect(expandJobContexts('unit-tests', job)).toEqual(['unit-tests']);
  });

  it('an expression-valued matrix (a string) is not evaluated — known gap', () => {
    const job = { strategy: { matrix: '${{ fromJSON(needs.x.outputs.m) }}' } };
    expect(expandJobContexts('dynamic', job)).toEqual(['dynamic']);
  });

  it('an empty matrix object falls back to the job id', () => {
    expect(expandJobContexts('empty', { strategy: { matrix: {} } })).toEqual(['empty']);
  });

  it('a matrix with exclude falls back to the job id — known gap, loud', () => {
    const job = { strategy: { matrix: { os: ['a', 'b'], exclude: [{ os: 'b' }] } } };
    expect(expandJobContexts('j', job)).toEqual(['j']);
  });
});

describe('CI triggers, fork-PR guard, Codecov uploads, and path filters (TASK-1613/1770/1888/1889)', () => {
  interface WorkflowStep {
    id?: string;
    name?: string;
    if?: string;
    uses?: string;
    run?: string;
    with?: Record<string, unknown>;
  }
  interface WorkflowDoc {
    on: { push?: { branches?: string[] } };
    jobs: Record<string, { if?: string; steps?: WorkflowStep[] }>;
  }
  interface CodecovDoc {
    flags?: Record<string, { paths?: string[] }>;
  }

  const ciPath = fileURLToPath(new URL('../../../../.github/workflows/ci.yml', import.meta.url));
  const codecovPath = fileURLToPath(new URL('../../../../codecov.yml', import.meta.url));
  const loadCi = (): WorkflowDoc => parseYaml(readFileSync(ciPath, 'utf-8')) as WorkflowDoc;
  const loadCodecov = (): CodecovDoc => parseYaml(readFileSync(codecovPath, 'utf-8')) as CodecovDoc;

  const SIX_PACKAGES = [
    'cache-invalidation',
    'clients',
    'config-resolver',
    'conversation-history',
    'embeddings',
    'identity',
  ] as const;

  const FORK_GUARD =
    "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";
  const unwrapIf = (expr: string | undefined): string =>
    String(expr ?? '')
      .trim()
      .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
      .trim();

  it('excludes both cloud-results/** and cloud-test/** from push triggers', () => {
    const branches = loadCi().on.push?.branches ?? [];
    expect(branches).toContain('**');
    expect(branches).toContain('!cloud-results/**');
    expect(branches).toContain('!cloud-test/**');
  });

  it('guards every job eligible to run on pull_request into main against fork PRs', () => {
    const jobs = loadCi().jobs;
    for (const [id, job] of Object.entries(jobs)) {
      const cond = unwrapIf(job.if);
      if (id === 'fixup-check') {
        expect(cond).toMatch(/&&\s*github\.base_ref != 'main'$/);
        continue;
      }
      if (id === 'changes') {
        expect(cond).toBe(FORK_GUARD);
        continue;
      }
      if (id === 'docker-build-smoke-ok') {
        expect(cond).toBe('always()');
        const steps = job.steps ?? [];
        expect(
          steps.some(step => String(step.uses).startsWith('actions/checkout')),
          'docker-build-smoke-ok must not checkout untrusted code'
        ).toBe(false);
        const reject = steps.find(
          step =>
            unwrapIf(step.if) ===
            "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository"
        );
        expect(reject, 'docker-build-smoke-ok missing fork-PR reject step').toBeDefined();
        expect(String(reject?.run)).toContain('exit 1');
        continue;
      }
      expect(cond, `job ${id} missing conjoined fork-PR guard`).toMatch(
        new RegExp(`&&\\s*\\(${FORK_GUARD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)$`)
      );
    }
  });

  it('sets disable_search: true on every Codecov coverage upload and uploads all six packages', () => {
    const jobs = loadCi().jobs;
    const coverageUploads = Object.values(jobs).flatMap(job =>
      (job.steps ?? []).filter(
        step =>
          String(step.uses).startsWith('codecov/codecov-action@') &&
          step.with?.report_type !== 'test_results'
      )
    );
    expect(coverageUploads.length).toBeGreaterThanOrEqual(9);
    for (const step of coverageUploads) {
      expect(step.with?.disable_search, `step "${step.name}"`).toBe(true);
    }

    const flagsInCi = new Set(coverageUploads.map(step => String(step.with?.flags)));
    const codecovFlags = loadCodecov().flags ?? {};
    for (const pkg of SIX_PACKAGES) {
      expect(flagsInCi.has(pkg), `ci.yml missing flag ${pkg}`).toBe(true);
      expect(codecovFlags[pkg]?.paths, `codecov.yml missing paths for ${pkg}`).toEqual([
        `packages/${pkg}/`,
      ]);
    }
  });

  it('uses develop/main/inputs.before base on both paths-filter steps and gates mutation-tests on develop', () => {
    const jobs = loadCi().jobs;
    for (const id of ['voice-engine-tests', 'docker-build-smoke']) {
      const filter = (jobs[id]?.steps ?? []).find(step => step.id === 'filter');
      expect(filter?.with?.base).toBe(
        "${{ inputs.before || (github.ref == 'refs/heads/main' && 'main' || 'develop') }}"
      );
    }

    const gate = (jobs['mutation-tests']?.steps ?? []).find(step => step.id === 'gate');
    expect(gate?.if).toBe(
      "github.ref != 'refs/heads/main' && needs.changes.outputs.run_all != 'true'"
    );
    expect(String(gate?.run)).toContain('pnpm ops mutation:gate --base "$BEFORE"');
    expect(String(gate?.run)).toContain("grep -qE '^0+$'");
    expect(String(gate?.run)).toMatch(/^\s*pnpm ops mutation:gate\s*$/m);
  });
});

describe('docker-build-smoke voice-engine paths-filter pin', () => {
  it('lists exactly the Dockerfile COPY set plus the Dockerfile itself', () => {
    const jobs = (
      parseYaml(
        readFileSync(
          fileURLToPath(new URL('../../../../.github/workflows/ci.yml', import.meta.url)),
          'utf-8'
        )
      ) as { jobs: Record<string, { steps?: { id?: string; with?: { filters?: string } }[] }> }
    ).jobs;
    const filter = (jobs['docker-build-smoke']?.steps ?? []).find(step => step.id === 'filter');
    const filters = parseYaml(String(filter?.with?.filters)) as Record<string, string[]>;

    // Derive the expected set from the Dockerfile's own COPY lines, so a file
    // added to the image cannot ship without also triggering the image smoke build.
    const dockerfile = readFileSync(
      fileURLToPath(new URL('../../../../services/voice-engine/Dockerfile', import.meta.url)),
      'utf-8'
    );
    const copyLines = dockerfile.split('\n').filter(line => line.startsWith('COPY '));
    expect(copyLines.length).toBeGreaterThan(0);
    const copySources: string[] = [];
    for (const line of copyLines) {
      const tokens = line.slice('COPY '.length).trim().split(/\s+/);
      expect(tokens.at(-1), `COPY destination in "${line}"`).toBe('./');
      copySources.push(...tokens.slice(0, -1));
    }
    const expected = [
      'services/voice-engine/Dockerfile',
      ...copySources.map(name => `services/voice-engine/${name}`),
    ];

    expect([...filters['voice-engine']].sort()).toEqual([...expected].sort());
  });
});
