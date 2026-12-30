import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { describe, it, expect } from 'vitest';
import { ROUTE_MANIFEST } from '@tzurot/clients';
import { JobType } from '@tzurot/common-types/constants/queue';
import {
  generateCoverageTopology,
  surfaceGap,
  checkCoverageTopology,
  writeCoverageTopology,
  COVERAGE_TOPOLOGY_PATH,
  EXEMPT_ROUTE_IDS,
} from './coverageTopology.js';
import { clearFileImportCache } from './importAssertions.js';

describe('generateCoverageTopology', () => {
  // Default root resolves to the repo root, so presence checks run against the
  // real mechanism files (all shipped) — see the gap tests below.
  const topology = generateCoverageTopology();

  it('is the v1 schema with surfaces sorted by id', () => {
    expect(topology.schema).toBe('coverage-topology/v1');
    const ids = topology.surfaces.map(s => s.id);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
  });

  it('enumerates one surface per non-exempt ROUTE_MANIFEST route (route-conformance)', () => {
    const routeSurfaces = topology.surfaces.filter(s => s.kind === 'http-route');
    expect(routeSurfaces.length).toBe(Object.keys(ROUTE_MANIFEST).length - EXEMPT_ROUTE_IDS.length);
    expect(routeSurfaces.every(s => s.mechanism === 'route-conformance')).toBe(true);
    expect(routeSurfaces.every(s => s.producer === 'client')).toBe(true);
    expect(routeSurfaces.every(s => s.consumer === 'api-gateway')).toBe(true);
  });

  it('enumerates the ten payload-bearing BullMQ jobs (bullmq-contract)', () => {
    const jobSurfaces = topology.surfaces.filter(s => s.kind === 'bullmq-job');
    // Build expected ids from the enum so a JobType value rename is caught.
    const expected = [
      `api-gateway:ai-worker:${JobType.AudioTranscription}`,
      `api-gateway:ai-worker:${JobType.ImageDescription}`,
      `api-gateway:ai-worker:${JobType.LLMGeneration}`,
      `api-gateway:bot-client:${JobType.ReleaseBroadcastDm}`,
      `api-gateway:bot-client:${JobType.RetentionNotifyDm}`,
      `api-gateway:bot-client:${JobType.CatalogDriftAlert}`,
      `api-gateway:bot-client:${JobType.OwnerChannelDelete}`,
      `api-gateway:ai-worker:${JobType.TtsRegenerate}`,
      `api-gateway:ai-worker:${JobType.VoiceCleanup}`,
      `ai-worker:bot-client:${JobType.OwnerAlert}`,
    ].sort();
    expect(jobSurfaces.map(s => s.id).sort()).toEqual(expected);
    expect(jobSurfaces.every(s => s.mechanism === 'bullmq-contract')).toBe(true);
    // ai-worker produces the owner alert; every other job is api-gateway-produced.
    expect(
      jobSurfaces
        .filter(s => s.producer === 'api-gateway')
        .map(s => s.id)
        .sort()
    ).toEqual(expected.filter(id => !id.includes(JobType.OwnerAlert)));
    expect(jobSurfaces.find(s => s.id.includes(JobType.OwnerAlert))?.producer).toBe('ai-worker');
    expect(jobSurfaces.find(s => s.id.includes(JobType.ReleaseBroadcastDm))?.consumer).toBe(
      'bot-client'
    );
  });

  it('includes the context-assembly envelope (golden-fixture, bot-client→ai-worker)', () => {
    const envelope = topology.surfaces.find(s => s.kind === 'context-envelope');
    expect(envelope?.id).toBe('bot-client:ai-worker:context-assembly');
    expect(envelope?.mechanism).toBe('golden-fixture');
    expect(envelope?.schemaRef).toBe('rawAssemblyInputsSchema');
    expect(envelope?.producer).toBe('bot-client');
    expect(envelope?.consumer).toBe('ai-worker');
  });

  it('requires each surface the tier its mechanism provides (route→component, job/envelope→contract)', () => {
    for (const s of topology.surfaces) {
      const expected = s.mechanism === 'route-conformance' ? 'component' : 'contract';
      expect(s.requiredTiers).toEqual([expected]);
    }
  });

  it('verifies mechanism presence: every surface is covered in this repo', () => {
    // The conformance harness, BullMQ contract tests, and golden-fixture all
    // exist, so actualTiers === requiredTiers and no surface shows a gap.
    expect(topology.surfaces.every(s => s.actualTiers.length === 1)).toBe(true);
    expect(topology.surfaces.filter(s => surfaceGap(s).length > 0)).toEqual([]);
  });

  it('downgrades actualTiers to empty (a real gap) when a mechanism test is absent', () => {
    // A root with none of the mechanism files → every surface gaps. Proves the
    // presence verification (not an optimistic assumption) drives actualTiers.
    const empty = generateCoverageTopology('/tmp/__no_such_tzurot_root__');
    expect(empty.surfaces.length).toBe(topology.surfaces.length);
    expect(empty.surfaces.every(s => s.actualTiers.length === 0)).toBe(true);
    expect(empty.surfaces.every(s => surfaceGap(s).length === 1)).toBe(true);
  });

  it('flags a CIRCULAR bullmq test (schemas referenced, but producer never imports createJobChain) as a gap', () => {
    // The execution-check's whole point: the OLD presence check ("a schema
    // safeParse appears") marks the jobs covered even for a circular test that
    // hand-rolls its payload. The producer-import requirement closes that — schema
    // present AND producer imports the REAL createJobChain.
    const tmpRoot = mkdtempSync(join(tmpdir(), 'topo-circular-'));
    const bullmqJobs = (root: string) =>
      generateCoverageTopology(root).surfaces.filter(s => s.kind === 'bullmq-job');
    const producerPath = join(
      tmpRoot,
      'services/api-gateway/src/utils/BullMQJobChainContract.producer.test.ts'
    );
    // Clear before the try (not in finally) for a known-empty starting state. No
    // finally-clear needed: tmpRoot paths are distinct from real project paths, so
    // the entries left here don't interfere with checkCoverageTopology's real-path
    // reads (those cache-miss and re-read fresh).
    clearFileImportCache();
    try {
      // A consumer-side contract test referencing all three job schemas — enough
      // for the old presence check to consider the jobs covered.
      const contractDir = join(tmpRoot, 'tests/e2e/contracts');
      mkdirSync(contractDir, { recursive: true });
      writeFileSync(
        join(contractDir, 'jobs.contract.test.ts'),
        'audioTranscriptionJobDataSchema.safeParse(x);\n' +
          'imageDescriptionJobDataSchema.safeParse(x);\n' +
          'llmGenerationJobDataSchema.parse(x);\n' +
          'releaseBroadcastDmJobDataSchema.safeParse(x);\n' +
          'retentionNotifyDmJobDataSchema.safeParse(x);\n' +
          'catalogDriftAlertJobDataSchema.safeParse(x);\n' +
          'ownerAlertJobDataSchema.safeParse(x);\n' +
          'ttsRegenerateJobDataSchema.safeParse(x);\n' +
          'voiceCleanupJobDataSchema.safeParse(x);\n' +
          'ownerChannelDeleteJobDataSchema.safeParse(x);\n'
      );
      mkdirSync(dirname(producerPath), { recursive: true });
      // The broadcast surface keys off ITS OWN producer test — keep it REAL in
      // both phases so this scenario isolates the job-chain producer check.
      const broadcastProducerPath = join(
        tmpRoot,
        'services/api-gateway/src/services/ReleaseBroadcastContract.producer.test.ts'
      );
      mkdirSync(dirname(broadcastProducerPath), { recursive: true });
      writeFileSync(
        broadcastProducerPath,
        "import { enqueueBroadcast } from './releaseBroadcast.js';\nenqueueBroadcast();\n"
      );
      // Likewise the retention-notify surface keys off ITS OWN producer test.
      const retentionProducerPath = join(
        tmpRoot,
        'services/api-gateway/src/services/retention/RetentionNotifyContract.producer.test.ts'
      );
      mkdirSync(dirname(retentionProducerPath), { recursive: true });
      writeFileSync(
        retentionProducerPath,
        "import { RetentionNotifyService } from './RetentionNotifyService.js';\n" +
          'new RetentionNotifyService();\n'
      );
      const driftProducerPath = join(
        tmpRoot,
        'services/api-gateway/src/services/CatalogDriftContract.producer.test.ts'
      );
      mkdirSync(dirname(driftProducerPath), { recursive: true });
      writeFileSync(
        driftProducerPath,
        "import { CatalogDriftChecker } from './CatalogDriftChecker.js';\nnew CatalogDriftChecker();\n"
      );

      // The owner-alert surface keys off ITS OWN producer test (ai-worker's real publisher).
      const ownerAlertProducerPath = join(
        tmpRoot,
        'services/ai-worker/src/jobs/OwnerAlertContract.producer.test.ts'
      );
      mkdirSync(dirname(ownerAlertProducerPath), { recursive: true });
      writeFileSync(
        ownerAlertProducerPath,
        "import { createOwnerAlertPublisher } from './ownerAlertPublisher.js';\n" +
          'createOwnerAlertPublisher();\n'
      );

      // The tts-regenerate surface keys off ITS OWN producer test (the real route).
      const ttsProducerPath = join(
        tmpRoot,
        'services/api-gateway/src/routes/user/TtsRegenerateContract.producer.test.ts'
      );
      mkdirSync(dirname(ttsProducerPath), { recursive: true });
      writeFileSync(
        ttsProducerPath,
        "import { handleTtsRegenerate } from './ttsRegenerate.js';\nhandleTtsRegenerate();\n"
      );

      // Circular: the producer hand-rolls a payload, importing the SCHEMA but never
      // the real createJobChain. All three job surfaces must still gap.
      writeFileSync(
        producerPath,
        "import { llmGenerationJobDataSchema } from '@tzurot/common-types';\n"
      );
      const jobChainSurfaces = (root: string) =>
        bullmqJobs(root).filter(
          s => s.consumer === 'ai-worker' && s.schemaRef !== 'ttsRegenerateJobDataSchema'
        );
      expect(jobChainSurfaces(tmpRoot).every(s => surfaceGap(s).length === 1)).toBe(true);
      // The broadcast surface (own real producer) stays covered throughout.
      expect(
        bullmqJobs(tmpRoot).find(s => s.schemaRef === 'releaseBroadcastDmJobDataSchema')
          ?.actualTiers
      ).toHaveLength(1);

      // The tts-regenerate surface gaps on its OWN circular producer (schema import,
      // no real route) even while the job-chain producer is real.
      const ttsSurface = (root: string) =>
        bullmqJobs(root).find(s => s.schemaRef === 'ttsRegenerateJobDataSchema');
      expect(ttsSurface(tmpRoot)?.actualTiers).toHaveLength(1);
      clearFileImportCache();
      writeFileSync(ttsProducerPath, "import { x } from './somethingElse.js';\n");
      expect(ttsSurface(tmpRoot)?.actualTiers).toHaveLength(0);
      clearFileImportCache();
      writeFileSync(
        ttsProducerPath,
        "import { handleTtsRegenerate } from './ttsRegenerate.js';\nhandleTtsRegenerate();\n"
      );

      // The voice-cleanup surface keys off its own producer test (the real enqueue helper).
      const voiceCleanupProducerPath = join(
        tmpRoot,
        'services/api-gateway/src/utils/VoiceCleanupContract.producer.test.ts'
      );
      mkdirSync(dirname(voiceCleanupProducerPath), { recursive: true });
      const voiceCleanupSurface = (root: string) =>
        bullmqJobs(root).find(s => s.schemaRef === 'voiceCleanupJobDataSchema');
      writeFileSync(
        voiceCleanupProducerPath,
        "import { enqueueVoiceCleanup } from './voiceCleanupQueue.js';\nenqueueVoiceCleanup();\n"
      );
      clearFileImportCache();
      expect(voiceCleanupSurface(tmpRoot)?.actualTiers).toHaveLength(1);
      clearFileImportCache();
      writeFileSync(voiceCleanupProducerPath, "import { x } from './somethingElse.js';\n");
      expect(voiceCleanupSurface(tmpRoot)?.actualTiers).toHaveLength(0);
      clearFileImportCache();
      writeFileSync(
        voiceCleanupProducerPath,
        "import { enqueueVoiceCleanup } from './voiceCleanupQueue.js';\nenqueueVoiceCleanup();\n"
      );

      // The owner-channel-delete surface keys off its own producer test.
      const ownerChannelDeleteProducerPath = join(
        tmpRoot,
        'services/api-gateway/src/utils/OwnerChannelDeleteContract.producer.test.ts'
      );
      mkdirSync(dirname(ownerChannelDeleteProducerPath), { recursive: true });
      const ownerChannelDeleteSurface = (root: string) =>
        bullmqJobs(root).find(s => s.schemaRef === 'ownerChannelDeleteJobDataSchema');
      writeFileSync(
        ownerChannelDeleteProducerPath,
        "import { enqueueOwnerChannelDelete } from './ownerChannelDeleteQueue.js';\nenqueueOwnerChannelDelete();\n"
      );
      clearFileImportCache();
      expect(ownerChannelDeleteSurface(tmpRoot)?.actualTiers).toHaveLength(1);
      clearFileImportCache();
      writeFileSync(ownerChannelDeleteProducerPath, "import { x } from './somethingElse.js';\n");
      expect(ownerChannelDeleteSurface(tmpRoot)?.actualTiers).toHaveLength(0);
      clearFileImportCache();
      writeFileSync(
        ownerChannelDeleteProducerPath,
        "import { enqueueOwnerChannelDelete } from './ownerChannelDeleteQueue.js';\nenqueueOwnerChannelDelete();\n"
      );

      // The owner-alert surface likewise gaps on its OWN circular producer.
      const ownerAlertSurface = (root: string) =>
        bullmqJobs(root).find(s => s.schemaRef === 'ownerAlertJobDataSchema');
      expect(ownerAlertSurface(tmpRoot)?.actualTiers).toHaveLength(1);
      clearFileImportCache();
      writeFileSync(ownerAlertProducerPath, "import { x } from './somethingElse.js';\n");
      expect(ownerAlertSurface(tmpRoot)?.actualTiers).toHaveLength(0);
      clearFileImportCache();
      writeFileSync(
        ownerAlertProducerPath,
        "import { createOwnerAlertPublisher } from './ownerAlertPublisher.js';\n" +
          'createOwnerAlertPublisher();\n'
      );

      // Contrast: import the real producer → the jobs are now covered. (Clear the
      // per-path import cache between the two reads of the same file.)
      clearFileImportCache();
      writeFileSync(
        producerPath,
        "import { createJobChain } from './jobChainOrchestrator.js';\ncreateJobChain();\n"
      );
      expect(bullmqJobs(tmpRoot).every(s => s.actualTiers.length === 1)).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('checkCoverageTopology', () => {
  it('reports up-to-date for the committed artifact (the real CI-gate happy path)', () => {
    // Default root = repo root → compares the committed coverage-topology.json
    // against a fresh generation. This is the exact assertion the CI gate makes,
    // so a drifted committed artifact fails here as well as in CI.
    expect(checkCoverageTopology()).toMatchObject({ upToDate: true, missing: false });
  });

  it('reports missing when the committed artifact is absent', () => {
    expect(checkCoverageTopology('/tmp/__no_such_tzurot_root__')).toMatchObject({
      upToDate: false,
      missing: true,
    });
  });

  it('round-trips writeCoverageTopology → check, and flags a tampered (stale) artifact', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'topo-'));
    try {
      mkdirSync(join(tmpRoot, dirname(COVERAGE_TOPOLOGY_PATH)), { recursive: true });
      const written = writeCoverageTopology(tmpRoot);
      // A fresh write byte-matches a re-generation against the same root.
      expect(checkCoverageTopology(tmpRoot)).toMatchObject({ upToDate: true, missing: false });
      // Tampering makes it stale: present, but no longer matching.
      writeFileSync(written, 'tampered\n');
      expect(checkCoverageTopology(tmpRoot)).toMatchObject({ upToDate: false, missing: false });
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('surfaceGap', () => {
  it('lists required tiers not present in actual', () => {
    expect(
      surfaceGap({
        id: 'x',
        kind: 'bullmq-job',
        producer: 'a',
        consumer: 'b',
        schemaRef: 's',
        mechanism: 'bullmq-contract',
        requiredTiers: ['contract', 'component'],
        actualTiers: ['component'],
      })
    ).toEqual(['contract']);
  });
});
