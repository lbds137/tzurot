/**
 * BullMQ Job Contract Tests
 *
 * These tests verify the contract between api-gateway (job producer) and
 * ai-worker (job consumer). They ensure both services use the same schemas
 * and types, catching breaking changes during refactoring.
 *
 * WHY THIS IS CRITICAL:
 * - The database schema undergoes extensive refactoring
 * - Job payloads reference database entities (Personality, User, etc.)
 * - Schema changes could silently break job contracts
 * - This test catches those breaks at build time
 */

import { describe, it, expect } from 'vitest';
import {
  audioTranscriptionJobDataSchema,
  imageDescriptionJobDataSchema,
  llmGenerationJobDataSchema,
  anyJobDataSchema,
  audioTranscriptionResultSchema,
  type AudioTranscriptionJobData,
  type ImageDescriptionJobData,
  type LLMGenerationJobData,
  type AudioTranscriptionResult,
  factExtractionJobDataSchema,
  type FactExtractionJobData,
  releaseBroadcastDmJobDataSchema,
  retentionNotifyDmJobDataSchema,
  catalogDriftAlertJobDataSchema,
  ownerAlertJobDataSchema,
  archiveSummaryJobDataSchema,
  type ArchiveSummaryJobData,
  buildArchiveSummaryJobData,
  ttsRegenerateJobDataSchema,
  type TtsRegenerateJobData,
} from './jobs.js';
import {
  shapesImportJobDataSchema,
  shapesImportResultSchema,
  type ShapesImportJobData,
  type ShapesImportJobResult,
  shapesExportJobDataSchema,
  type ShapesExportJobData,
  type ShapesExportJobResult,
  shapesExportResultSchema,
} from './shapes-import.js';
import { accountExportJobDataSchema } from './account-export.js';
import { COALESCING } from '../constants/message.js';
import { JobType, JobStatus } from '../constants/queue.js';
import {
  MINIMAL_CONTEXT,
  AUDIO_ATTACHMENT,
  DISCORD_DESTINATION,
  REQUEST_IDS,
} from './test/fixtures.js';

describe('BullMQ Job Contract Tests', () => {
  describe('Schema Validation - Audio Transcription Job', () => {
    it('should validate a valid audio transcription job', () => {
      const validJob: AudioTranscriptionJobData = {
        requestId: REQUEST_IDS.audioTranscription,
        jobType: JobType.AudioTranscription,
        responseDestination: DISCORD_DESTINATION,
        attachment: AUDIO_ATTACHMENT,
        context: { ...MINIMAL_CONTEXT, channelId: 'channel-123' },
      };

      const result = audioTranscriptionJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
    });

    it('should reject audio transcription job missing required fields', () => {
      const invalidJob = {
        requestId: 'req-test-123',
        jobType: JobType.AudioTranscription,
        // Missing: responseDestination, attachment, context
      };

      const result = audioTranscriptionJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.length).toBeGreaterThan(0);
      }
    });

    it('should reject audio transcription job with wrong jobType', () => {
      const invalidJob = {
        requestId: 'req-test-123',
        jobType: JobType.LLMGeneration, // Wrong type
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        attachment: {
          url: 'https://example.com/audio.mp3',
          contentType: 'audio/mpeg',
        },
        context: { userId: 'user-123', channelId: 'channel-123' },
      };

      const result = audioTranscriptionJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });
  });

  describe('Schema Validation - Fact Extraction Job', () => {
    const UUID_A = '4f9b0f66-0000-4000-8000-00000000000a';
    const UUID_B = '4f9b0f66-0000-4000-8000-00000000000b';
    const UUID_C = '4f9b0f66-0000-4000-8000-00000000000c';

    it('should validate a valid fact extraction job', () => {
      const validJob: FactExtractionJobData = {
        requestId: 'req-fact-extract-1',
        jobType: JobType.FactExtraction,
        responseDestination: DISCORD_DESTINATION,
        version: 1,
        channelId: 'channel-123',
        personalityId: UUID_A,
        sourceMemoryIds: [UUID_B, UUID_C],
        windowStart: UUID_B,
      };

      const result = factExtractionJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
    });

    it('budgetExempt is optional and survives the parse (backfill jobs set it true)', () => {
      const base = {
        requestId: 'req-fact-extract-exempt',
        jobType: JobType.FactExtraction,
        responseDestination: DISCORD_DESTINATION,
        channelId: 'backfill',
        personalityId: UUID_A,
        sourceMemoryIds: [UUID_B],
        windowStart: UUID_B,
      };

      const without = factExtractionJobDataSchema.safeParse(base);
      expect(without.success).toBe(true);
      if (without.success) {
        expect(without.data.budgetExempt).toBeUndefined();
      }

      const withFlag = factExtractionJobDataSchema.safeParse({ ...base, budgetExempt: true });
      expect(withFlag.success).toBe(true);
      if (withFlag.success) {
        expect(withFlag.data.budgetExempt).toBe(true); // must not be stripped (strip-mode pin)
      }

      const withCycles = factExtractionJobDataSchema.safeParse({ ...base, busyCycles: 3 });
      expect(withCycles.success).toBe(true);
      if (withCycles.success) {
        expect(withCycles.data.busyCycles).toBe(3); // poison-cap counter survives the parse
      }

      const withReextract = factExtractionJobDataSchema.safeParse({
        ...base,
        forceReextract: true,
      });
      expect(withReextract.success).toBe(true);
      if (withReextract.success) {
        expect(withReextract.data.forceReextract).toBe(true); // explicit re-extract flag survives the parse
      }
    });

    it('should reject an empty sourceMemoryIds batch', () => {
      const invalidJob = {
        requestId: 'req-fact-extract-2',
        jobType: JobType.FactExtraction,
        responseDestination: DISCORD_DESTINATION,
        channelId: 'channel-123',
        personalityId: UUID_A,
        sourceMemoryIds: [],
        windowStart: UUID_B,
      };

      const result = factExtractionJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });

    it('should reject non-uuid memory ids', () => {
      const invalidJob = {
        requestId: 'req-fact-extract-3',
        jobType: JobType.FactExtraction,
        responseDestination: DISCORD_DESTINATION,
        channelId: 'channel-123',
        personalityId: UUID_A,
        sourceMemoryIds: ['not-a-uuid'],
        windowStart: UUID_B,
      };

      const result = factExtractionJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });

    it('should participate in the discriminated union', () => {
      const job = {
        requestId: 'req-fact-extract-4',
        jobType: JobType.FactExtraction,
        responseDestination: DISCORD_DESTINATION,
        channelId: 'channel-123',
        personalityId: UUID_A,
        sourceMemoryIds: [UUID_B],
        windowStart: UUID_B,
      };

      const result = anyJobDataSchema.safeParse(job);
      expect(result.success).toBe(true);
    });
  });

  describe('Schema Validation - Archive Summary Job', () => {
    const UUID_MEMORY = '4f9b0f66-1111-4000-8000-00000000000a';
    const UUID_PERSONALITY = '4f9b0f66-1111-4000-8000-00000000000b';

    it('should validate a valid archive summary job', () => {
      const validJob: ArchiveSummaryJobData = {
        requestId: 'req-archive-summary-1',
        jobType: JobType.ArchiveSummary,
        responseDestination: DISCORD_DESTINATION,
        version: 1,
        memoryId: UUID_MEMORY,
        personalityId: UUID_PERSONALITY,
        reason: 'write',
      };

      const result = archiveSummaryJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
    });

    it('should reject a non-uuid memoryId', () => {
      const invalidJob = {
        requestId: 'req-archive-summary-2',
        jobType: JobType.ArchiveSummary,
        responseDestination: DISCORD_DESTINATION,
        memoryId: 'not-a-uuid',
        personalityId: UUID_PERSONALITY,
        reason: 'write',
      };

      const result = archiveSummaryJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });

    it('should reject an unknown reason', () => {
      const invalidJob = {
        requestId: 'req-archive-summary-3',
        jobType: JobType.ArchiveSummary,
        responseDestination: DISCORD_DESTINATION,
        memoryId: UUID_MEMORY,
        personalityId: UUID_PERSONALITY,
        reason: 'unknown',
      };

      const result = archiveSummaryJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });

    it('should participate in the discriminated union', () => {
      const job = {
        requestId: 'req-archive-summary-4',
        jobType: JobType.ArchiveSummary,
        responseDestination: DISCORD_DESTINATION,
        memoryId: UUID_MEMORY,
        personalityId: UUID_PERSONALITY,
        reason: 'retrieval',
      };

      const result = anyJobDataSchema.safeParse(job);
      expect(result.success).toBe(true);
    });
  });

  describe('buildArchiveSummaryJobData', () => {
    const UUID_MEMORY = '4f9b0f66-1111-4000-8000-00000000000a';
    const UUID_PERSONALITY = '4f9b0f66-1111-4000-8000-00000000000b';

    it('builds the exact payload for a given memoryId/personalityId/reason', () => {
      const jobData = buildArchiveSummaryJobData({
        memoryId: UUID_MEMORY,
        personalityId: UUID_PERSONALITY,
        reason: 'write',
      });

      expect(jobData).toEqual({
        requestId: `archive-summary-${UUID_MEMORY}`,
        jobType: JobType.ArchiveSummary,
        responseDestination: { type: 'api' },
        version: 1,
        memoryId: UUID_MEMORY,
        personalityId: UUID_PERSONALITY,
        reason: 'write',
      });
    });

    it.each(['write', 'retrieval', 'sweep'] as const)(
      'parses clean against archiveSummaryJobDataSchema for reason=%s',
      reason => {
        const jobData = buildArchiveSummaryJobData({
          memoryId: UUID_MEMORY,
          personalityId: UUID_PERSONALITY,
          reason,
        });

        const result = archiveSummaryJobDataSchema.safeParse(jobData);
        expect(result.success).toBe(true);
      }
    );
  });

  describe('Schema Validation - Image Description Job', () => {
    it('should validate a valid image description job', () => {
      const validJob: ImageDescriptionJobData = {
        requestId: 'req-test-456',
        jobType: JobType.ImageDescription,
        responseDestination: {
          type: 'discord',
          channelId: 'channel-123',
        },
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: 'image/png',
            name: 'image.png',
            size: 2048,
          },
        ],
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        context: {
          userId: 'user-123',
          channelId: 'channel-123',
        },
      };

      const result = imageDescriptionJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
    });

    it('should reject image description job with empty attachments array', () => {
      const invalidJob = {
        requestId: 'req-test-456',
        jobType: JobType.ImageDescription,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        attachments: [], // Empty array not allowed
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        context: { userId: 'user-123', channelId: 'channel-123' },
      };

      const result = imageDescriptionJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some(issue => issue.message.includes('At least one'))).toBe(
          true
        );
      }
    });

    it('should accept and preserve parentRequestId when present', () => {
      const validJob = {
        requestId: 'req-test-456-image',
        jobType: JobType.ImageDescription,
        responseDestination: {
          type: 'discord',
          channelId: 'channel-123',
        },
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: 'image/png',
            name: 'image.png',
            size: 2048,
          },
        ],
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        context: {
          userId: 'user-123',
          channelId: 'channel-123',
        },
        parentRequestId: 'req-test-456',
      } satisfies ImageDescriptionJobData;

      const result = imageDescriptionJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.parentRequestId).toBe('req-test-456');
      }
    });

    it('should validate without parentRequestId (optional field)', () => {
      const validJob = {
        requestId: 'req-test-456',
        jobType: JobType.ImageDescription,
        responseDestination: {
          type: 'discord',
          channelId: 'channel-123',
        },
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: 'image/png',
            name: 'image.png',
            size: 2048,
          },
        ],
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        context: {
          userId: 'user-123',
          channelId: 'channel-123',
        },
      } satisfies ImageDescriptionJobData;

      const result = imageDescriptionJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
    });
  });

  describe('Reroll payer', () => {
    const childContext = { userId: 'author', channelId: 'channel-123', payerUserId: 'operator' };
    const personality = {
      id: 'personality-123',
      name: 'TestPersonality',
      displayName: 'Test Personality',
      slug: 'test',
      ownerId: 'owner-uuid-test',
      systemPrompt: 'You are a helpful assistant',
      model: 'gpt-4',
      provider: 'openrouter',
      temperature: 0.7,
      maxTokens: 2000,
      contextWindowTokens: 8192,
      characterInfo: 'A helpful test personality',
      personalityTraits: 'Helpful, friendly',
      voiceEnabled: false,
    };

    it('keeps payerUserId on an audio transcription job context', () => {
      const result = audioTranscriptionJobDataSchema.parse({
        requestId: 'req-payer-audio',
        jobType: JobType.AudioTranscription,
        responseDestination: DISCORD_DESTINATION,
        attachment: AUDIO_ATTACHMENT,
        context: childContext,
      });

      expect(result.context).toEqual(childContext);
    });

    it('keeps payerUserId on an image description job context', () => {
      const result = imageDescriptionJobDataSchema.parse({
        requestId: 'req-payer-image',
        jobType: JobType.ImageDescription,
        responseDestination: DISCORD_DESTINATION,
        attachments: [{ url: 'https://example.com/image.png', contentType: 'image/png' }],
        personality,
        context: childContext,
      });

      expect(result.context).toEqual(childContext);
    });

    it('rejects a generation job whose reroll names no payer', () => {
      const job = {
        requestId: 'req-payer-llm',
        jobType: JobType.LLMGeneration,
        responseDestination: DISCORD_DESTINATION,
        personality,
        message: 'Hello',
        context: {
          kind: 'envelope',
          userId: 'author',
          rawAssemblyInputs: { rawMessageContent: 'Hello' },
          reroll: { rowId: 'row-1', attemptId: 'attempt-1' },
        },
      };

      const result = llmGenerationJobDataSchema.safeParse(job);

      expect(result.success).toBe(false);
      expect(result.error?.issues.map(issue => issue.path)).toEqual([
        ['context', 'reroll', 'payerUserId'],
      ]);
    });
  });

  describe('Schema Validation - Audio Transcription Result', () => {
    it('should validate a successful transcription result', () => {
      const validResult: AudioTranscriptionResult = {
        requestId: 'req-audio-123',
        success: true,
        content: 'This is the transcribed text from the audio file.',
        attachmentUrl: 'https://cdn.discordapp.com/attachments/123/456/audio.ogg',
        attachmentName: 'audio.ogg',
        metadata: {
          processingTimeMs: 1500,
          duration: 30.5,
        },
      };

      const result = audioTranscriptionResultSchema.safeParse(validResult);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.content).toBe('This is the transcribed text from the audio file.');
        expect(result.data.success).toBe(true);
      }
    });

    it('should validate a failed transcription result', () => {
      const failedResult: AudioTranscriptionResult = {
        requestId: 'req-audio-456',
        success: false,
        error: 'Audio file too large or corrupted',
        attachmentUrl: 'https://cdn.discordapp.com/attachments/123/456/audio.ogg',
        attachmentName: 'audio.ogg',
        metadata: {
          processingTimeMs: 250,
          duration: 0,
        },
      };

      const result = audioTranscriptionResultSchema.safeParse(failedResult);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.success).toBe(false);
        expect(result.data.error).toBe('Audio file too large or corrupted');
        expect(result.data.content).toBeUndefined();
      }
    });

    it('should validate result with sourceReferenceNumber', () => {
      const validResult: AudioTranscriptionResult = {
        requestId: 'req-audio-789',
        success: true,
        content: 'Transcribed from referenced message',
        sourceReferenceNumber: 1,
        metadata: {
          processingTimeMs: 800,
        },
      };

      const result = audioTranscriptionResultSchema.safeParse(validResult);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.sourceReferenceNumber).toBe(1);
      }
    });

    it('should reject result missing required requestId', () => {
      const invalidResult = {
        success: true,
        content: 'Some content',
      };

      const result = audioTranscriptionResultSchema.safeParse(invalidResult);
      expect(result.success).toBe(false);
    });

    it('should reject result missing required success field', () => {
      const invalidResult = {
        requestId: 'req-test',
        content: 'Some content',
      };

      const result = audioTranscriptionResultSchema.safeParse(invalidResult);
      expect(result.success).toBe(false);
    });

    it('should validate minimal result (only required fields)', () => {
      const minimalResult = {
        requestId: 'req-minimal',
        success: true,
      };

      const result = audioTranscriptionResultSchema.safeParse(minimalResult);
      expect(result.success).toBe(true);
    });

    it('should validate a failed result with failureReason "unsupported_format"', () => {
      const failedResult: AudioTranscriptionResult = {
        requestId: 'req-audio-format',
        success: false,
        error: 'Audio format not recognised',
        failureReason: 'unsupported_format',
      };

      const result = audioTranscriptionResultSchema.safeParse(failedResult);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.failureReason).toBe('unsupported_format');
      }
    });

    it('should validate a failed result with failureReason "too_large"', () => {
      const failedResult: AudioTranscriptionResult = {
        requestId: 'req-audio-too-large',
        success: false,
        error: 'Attachment exceeds download byte cap',
        failureReason: 'too_large',
      };

      const result = audioTranscriptionResultSchema.safeParse(failedResult);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.failureReason).toBe('too_large');
      }
    });
  });

  describe('Schema Validation - LLM Generation Job', () => {
    it('should validate a valid LLM generation job with minimal fields', () => {
      const validJob: LLMGenerationJobData = {
        requestId: 'req-test-789',
        jobType: JobType.LLMGeneration,
        responseDestination: {
          type: 'discord',
          channelId: 'channel-123',
        },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'Hello, world!',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
        },
      };

      const result = llmGenerationJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
    });

    it('should validate LLM generation job with full context', () => {
      const validJob: LLMGenerationJobData = {
        requestId: 'req-test-789',
        jobType: JobType.LLMGeneration,
        responseDestination: {
          type: 'discord',
          channelId: 'channel-123',
        },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'Hello, world!',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          userName: 'TestUser',
          channelId: 'channel-123',
          serverId: 'server-123',
          sessionId: 'session-123',
          activePersonaId: 'persona-123',
          activePersonaName: 'TestPersona',
          attachments: [
            {
              url: 'https://example.com/file.pdf',
              contentType: 'application/pdf',
              name: 'file.pdf',
              size: 1024,
            },
          ],
          environment: {
            type: 'guild',
            guild: {
              id: 'guild-123',
              name: 'Test Guild',
            },
            channel: {
              id: 'channel-123',
              name: 'test-channel',
              type: 'GUILD_TEXT',
            },
          },
          referencedMessages: [
            {
              referenceNumber: 1,
              discordMessageId: 'msg-123',
              discordUserId: 'user-456',
              authorUsername: 'testuser',
              authorDisplayName: 'Test User',
              content: 'Referenced content',
              embeds: '',
              timestamp: new Date().toISOString(),
              locationContext: 'Test Server / #general',
            },
          ],
        },
        dependencies: [
          {
            jobId: 'audio-job-123',
            type: JobType.AudioTranscription,
            status: JobStatus.Completed,
            resultKey: 'result:audio-job-123',
          },
        ],
      };

      const result = llmGenerationJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
    });

    it('should accept an optional configSource stamped by the gateway and reject unknown values', () => {
      const base: LLMGenerationJobData = {
        requestId: 'req-config-source',
        jobType: JobType.LLMGeneration,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'Hello',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
        },
      };

      // Omitted is valid (backward compatibility with in-flight jobs)
      expect(llmGenerationJobDataSchema.safeParse(base).success).toBe(true);

      // Each cascade tier round-trips
      for (const source of ['personality', 'user-personality', 'user-default'] as const) {
        const parsed = llmGenerationJobDataSchema.safeParse({ ...base, configSource: source });
        expect(parsed.success).toBe(true);
        if (parsed.success) {
          expect(parsed.data.configSource).toBe(source);
        }
      }

      // Unknown source is rejected
      expect(
        llmGenerationJobDataSchema.safeParse({ ...base, configSource: 'free-default' }).success
      ).toBe(false);
    });

    it('should accept both string and object message types', () => {
      // String message
      const jobWithString: LLMGenerationJobData = {
        requestId: 'req-test-string',
        jobType: JobType.LLMGeneration,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'String message',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
        },
      };

      const resultString = llmGenerationJobDataSchema.safeParse(jobWithString);
      expect(resultString.success).toBe(true);

      // Object message (for multimodal)
      const jobWithObject: LLMGenerationJobData = {
        requestId: 'req-test-object',
        jobType: JobType.LLMGeneration,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: { type: 'multimodal', content: 'Object message' },
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
        },
      };

      const resultObject = llmGenerationJobDataSchema.safeParse(jobWithObject);
      expect(resultObject.success).toBe(true);
    });

    it('accepts and preserves skippedMessages up to COALESCING.MAX_SKIPPED_MESSAGES and rejects overflow or empty ids', () => {
      const baseJob: LLMGenerationJobData = {
        requestId: 'req-coalesced',
        jobType: JobType.LLMGeneration,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'Survivor message',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'Survivor message' },
          userId: 'user-3',
          skippedMessages: [
            { messageId: 'msg-1', authorId: 'user-1' },
            { messageId: 'msg-2', authorId: 'user-2' },
          ],
        },
      };

      const parsed = llmGenerationJobDataSchema.safeParse(baseJob);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.context.skippedMessages).toEqual([
          { messageId: 'msg-1', authorId: 'user-1' },
          { messageId: 'msg-2', authorId: 'user-2' },
        ]);
      }

      const overCap = Array.from({ length: COALESCING.MAX_SKIPPED_MESSAGES + 1 }, (_, i) => ({
        messageId: `msg-${i}`,
        authorId: `user-${i}`,
      }));
      expect(
        llmGenerationJobDataSchema.safeParse({
          ...baseJob,
          context: { ...baseJob.context, skippedMessages: overCap },
        }).success
      ).toBe(false);

      expect(
        llmGenerationJobDataSchema.safeParse({
          ...baseJob,
          context: {
            ...baseJob.context,
            skippedMessages: [{ messageId: '', authorId: 'user-1' }],
          },
        }).success
      ).toBe(false);
    });
  });

  describe('Context kind discriminant + envelope invariant', () => {
    // Pure builder — each test owns its data; no shared mutable state.
    const buildLlmJob = (context: Record<string, unknown>): Record<string, unknown> => ({
      requestId: 'req-kind',
      jobType: JobType.LLMGeneration,
      responseDestination: { type: 'discord', channelId: 'channel-123' },
      personality: {
        id: 'personality-123',
        name: 'TestPersonality',
        displayName: 'Test Personality',
        slug: 'test',
        ownerId: 'owner-uuid-test',
        systemPrompt: 'You are a helpful assistant',
        model: 'gpt-4',
        provider: 'openrouter',
        temperature: 0.7,
        maxTokens: 2000,
        contextWindowTokens: 8192,
        characterInfo: 'A helpful test personality',
        personalityTraits: 'Helpful, friendly',
        voiceEnabled: false,
      },
      message: 'Hello, world!',
      context,
    });

    const minimalRawAssemblyInputs = { rawMessageContent: 'hello' };

    const parseWithTurnMode = (extra: Record<string, unknown>) =>
      llmGenerationJobDataSchema.safeParse(
        buildLlmJob({
          kind: 'envelope',
          userId: 'user-123',
          rawAssemblyInputs: minimalRawAssemblyInputs,
          ...extra,
        })
      );

    it('keeps a valid turnMode on the job context through the parse', () => {
      const turnMode = { usesPast: false, leavesTrace: false, knowsYou: true };
      expect(parseWithTurnMode({ turnMode }).data?.context.turnMode).toEqual(turnMode);
    });

    it('rejects a malformed job-context turnMode', () => {
      expect(parseWithTurnMode({ turnMode: { usesPast: true } }).success).toBe(false);
    });

    it('accepts a job context without a turnMode', () => {
      const result = parseWithTurnMode({});
      expect(result.success).toBe(true);
      expect(result.data?.context).not.toHaveProperty('turnMode');
    });

    it('rejects an absent kind (the retired legacy-tolerance default)', () => {
      // The schema once defaulted an absent discriminant to 'legacy' so jobs
      // queued by a pre-cutover bot could still parse. Queue retention caps
      // age those out within days; the tolerance is retired and a missing
      // kind now fails at the gateway enqueue, not one step later.
      const result = llmGenerationJobDataSchema.safeParse(buildLlmJob({ userId: 'user-123' }));
      expect(result.success).toBe(false);
    });

    it("rejects an explicit kind:'legacy' context even with the re-derivable fields inline", () => {
      const result = llmGenerationJobDataSchema.safeParse(
        buildLlmJob({
          kind: 'legacy',
          userId: 'user-123',
          conversationHistory: [],
          referencedMessages: [],
          mentionedPersonas: [],
          referencedChannels: [],
        })
      );
      expect(result.success).toBe(false);
    });

    it('accepts an envelope-kind context with rawAssemblyInputs and without the 4 fields', () => {
      const result = llmGenerationJobDataSchema.safeParse(
        buildLlmJob({
          kind: 'envelope',
          userId: 'user-123',
          rawAssemblyInputs: minimalRawAssemblyInputs,
        })
      );
      expect(result.success).toBe(true);
    });

    it('rejects an envelope-kind context missing rawAssemblyInputs (superRefine invariant)', () => {
      const result = llmGenerationJobDataSchema.safeParse(
        buildLlmJob({ kind: 'envelope', userId: 'user-123' })
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.some(i => i.path.includes('rawAssemblyInputs'))).toBe(true);
      }
    });

    it('preserves isWeighIn through validation (regression guard for the prior schema drift)', () => {
      const result = llmGenerationJobDataSchema.safeParse(
        buildLlmJob({
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          isWeighIn: true,
        })
      );
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.context.isWeighIn).toBe(true);
      }
    });
  });

  describe('Discriminated Union Schema', () => {
    it('should correctly discriminate audio transcription jobs', () => {
      const audioJob = {
        requestId: 'req-audio',
        jobType: JobType.AudioTranscription,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        attachment: {
          url: 'https://example.com/audio.mp3',
          contentType: 'audio/mpeg',
        },
        context: { userId: 'user-123', channelId: 'channel-123' },
      };

      const result = anyJobDataSchema.safeParse(audioJob);
      expect(result.success).toBe(true);
    });

    it('should correctly discriminate image description jobs', () => {
      const imageJob = {
        requestId: 'req-image',
        jobType: JobType.ImageDescription,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        attachments: [
          {
            url: 'https://example.com/image.png',
            contentType: 'image/png',
          },
        ],
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        context: { userId: 'user-123', channelId: 'channel-123' },
      };

      const result = anyJobDataSchema.safeParse(imageJob);
      expect(result.success).toBe(true);
    });

    it('should correctly discriminate LLM generation jobs', () => {
      const llmJob = {
        requestId: 'req-llm',
        jobType: JobType.LLMGeneration,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'Test message',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
        },
      };

      const result = anyJobDataSchema.safeParse(llmJob);
      expect(result.success).toBe(true);
    });

    it('should reject jobs with invalid jobType discriminator', () => {
      const invalidJob = {
        requestId: 'req-invalid',
        jobType: 'InvalidJobType', // Not a valid JobType enum value
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        message: 'Test',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
        },
      };

      const result = anyJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });
  });

  describe('Schema Version Field', () => {
    it('should default version to 1 when not provided', () => {
      const jobWithoutVersion = {
        requestId: 'req-test',
        jobType: JobType.AudioTranscription,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        attachment: {
          url: 'https://example.com/audio.mp3',
          contentType: 'audio/mpeg',
        },
        context: { userId: 'user-123', channelId: 'channel-123' },
      };

      const result = audioTranscriptionJobDataSchema.safeParse(jobWithoutVersion);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.version).toBe(1);
      }
    });

    it('should accept explicit version 1', () => {
      const jobWithVersion = {
        requestId: 'req-test',
        jobType: JobType.AudioTranscription,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        attachment: {
          url: 'https://example.com/audio.mp3',
          contentType: 'audio/mpeg',
        },
        context: { userId: 'user-123', channelId: 'channel-123' },
        version: 1,
      };

      const result = audioTranscriptionJobDataSchema.safeParse(jobWithVersion);
      expect(result.success).toBe(true);
    });
  });

  describe('JobContext Guild Info Fields', () => {
    it('should include participantGuildInfo for extended context participants', () => {
      const validJob: LLMGenerationJobData = {
        requestId: 'req-guild-info-test',
        jobType: JobType.LLMGeneration,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'Hello!',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          activePersonaId: 'persona-123',
          activePersonaName: 'ActiveUser',
          activePersonaGuildInfo: {
            roles: ['Admin', 'Developer'],
            displayColor: '#FF5733',
            joinedAt: '2023-05-15T10:30:00.000Z',
          },
          participantGuildInfo: {
            'discord:user-456': {
              roles: ['Member', 'Verified'],
              displayColor: '#00FF00',
              joinedAt: '2024-01-20T08:15:00.000Z',
            },
            'discord:user-789': {
              roles: ['Moderator'],
              displayColor: '#0000FF',
            },
          },
        },
      };

      const result = llmGenerationJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.context.participantGuildInfo).toBeDefined();
        expect(result.data.context.participantGuildInfo?.['discord:user-456']).toEqual({
          roles: ['Member', 'Verified'],
          displayColor: '#00FF00',
          joinedAt: '2024-01-20T08:15:00.000Z',
        });
        expect(result.data.context.participantGuildInfo?.['discord:user-789']).toEqual({
          roles: ['Moderator'],
          displayColor: '#0000FF',
        });
      }
    });

    it('should accept context with isVoiceMessage flag', () => {
      const validJob: LLMGenerationJobData = {
        requestId: 'req-voice-message-test',
        jobType: JobType.LLMGeneration,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'Hello!',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          isVoiceMessage: true,
        },
      };

      const result = llmGenerationJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.context.isVoiceMessage).toBe(true);
      }
    });

    it('should accept context without participantGuildInfo (optional field)', () => {
      const validJob: LLMGenerationJobData = {
        requestId: 'req-no-guild-info',
        jobType: JobType.LLMGeneration,
        responseDestination: { type: 'discord', channelId: 'channel-123' },
        personality: {
          id: 'personality-123',
          name: 'TestPersonality',
          displayName: 'Test Personality',
          slug: 'test',
          ownerId: 'owner-uuid-test',
          systemPrompt: 'You are a helpful assistant',
          model: 'gpt-4',
          provider: 'openrouter',
          temperature: 0.7,
          maxTokens: 2000,
          contextWindowTokens: 8192,
          characterInfo: 'A helpful test personality',
          personalityTraits: 'Helpful, friendly',
          voiceEnabled: false,
        },
        message: 'Hello!',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
        },
      };

      const result = llmGenerationJobDataSchema.safeParse(validJob);
      expect(result.success).toBe(true);
    });
  });

  describe('Producer-Consumer Contract', () => {
    it('should document the contract: producer validates, consumer trusts', () => {
      // This test serves as documentation:
      //
      // JOB DATA CONTRACT (api-gateway → ai-worker):
      //
      // PRODUCER (api-gateway):
      // - Uses addValidatedJob() from validatedQueue.ts
      // - Validates ALL jobs with Zod schemas before enqueueing
      // - Throws error if validation fails (job never enters queue)
      //
      // CONSUMER (ai-worker):
      // - Receives jobs from queue
      // - Can trust job structure matches TypeScript types
      // - Should NOT duplicate validation (already done by producer)
      //
      // JOB RESULT CONTRACT (ai-worker → api-gateway):
      //
      // PRODUCER (ai-worker):
      // - Returns results matching *ResultSchema (e.g., AudioTranscriptionResult)
      // - Uses shared types from @tzurot/common-types
      //
      // CONSUMER (api-gateway):
      // - Uses job.waitUntilFinished() to receive results
      // - Type-casts result using shared types (e.g., `as AudioTranscriptionResult`)
      // - See: transcribe.ts:108 for example usage
      //
      // CONTRACT:
      // - Jobs in queue are ALWAYS valid (guaranteed by producer validation)
      // - Results from ai-worker match shared result types
      // - Consumer code should use shared types from @tzurot/common-types
      // - Breaking changes to schemas MUST be coordinated between services
      //
      // PHASE 1 SAFETY:
      // - These tests catch schema/type mismatches at build time
      // - Prevents silent breakage during database schema refactoring
      // - Changes to Personality, User, or Context require updating these tests

      expect(true).toBe(true); // This test always passes - it's just documentation
    });
  });

  describe('Schema Validation - Shapes Import Job', () => {
    const validJobData: ShapesImportJobData = {
      userId: '550e8400-e29b-41d4-a716-446655440000',
      discordUserId: '123456789012345678',
      sourceSlug: 'test-shape',
      importJobId: '660e8400-e29b-41d4-a716-446655440000',
      importType: 'full',
    };

    it('should validate a valid full import job', () => {
      const result = shapesImportJobDataSchema.safeParse(validJobData);
      expect(result.success).toBe(true);
    });

    it('should validate a memory_only import', () => {
      const memoryOnlyJob: ShapesImportJobData = {
        ...validJobData,
        importType: 'memory_only',
      };

      const result = shapesImportJobDataSchema.safeParse(memoryOnlyJob);
      expect(result.success).toBe(true);
    });

    it('should reject job with invalid importType', () => {
      const invalidJob = { ...validJobData, importType: 'partial' };
      const result = shapesImportJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });

    it('should reject job with non-UUID userId', () => {
      const invalidJob = { ...validJobData, userId: 'not-a-uuid' };
      const result = shapesImportJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });

    it('should reject job missing required fields', () => {
      const invalidJob = { userId: validJobData.userId };
      const result = shapesImportJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });

    it('should reject job with empty sourceSlug', () => {
      const invalidJob = { ...validJobData, sourceSlug: '' };
      const result = shapesImportJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });
  });

  describe('Schema Validation - Shapes Import Result', () => {
    it('should validate a successful import result', () => {
      const validResult: ShapesImportJobResult = {
        success: true,
        personalityId: '550e8400-e29b-41d4-a716-446655440000',
        personalitySlug: 'test-shape',
        memoriesImported: 150,
        memoriesFailed: 2,
        importType: 'full',
      };

      const result = shapesImportResultSchema.safeParse(validResult);
      expect(result.success).toBe(true);
    });

    it('should validate a failed import result', () => {
      const failedResult: ShapesImportJobResult = {
        success: false,
        memoriesImported: 0,
        memoriesFailed: 0,
        importType: 'full',
        error: 'No shapes.inc credentials found. Use /shapes auth first.',
      };

      const result = shapesImportResultSchema.safeParse(failedResult);
      expect(result.success).toBe(true);
    });

    it('should reject result with negative memoriesImported', () => {
      const invalidResult = {
        success: true,
        memoriesImported: -1,
        memoriesFailed: 0,
        importType: 'full',
      };

      const result = shapesImportResultSchema.safeParse(invalidResult);
      expect(result.success).toBe(false);
    });

    it('should reject result missing required success field', () => {
      const invalidResult = {
        memoriesImported: 10,
        memoriesFailed: 0,
        importType: 'full',
      };

      const result = shapesImportResultSchema.safeParse(invalidResult);
      expect(result.success).toBe(false);
    });
  });

  describe('Schema Validation - Shapes Export Job', () => {
    const validJobData: ShapesExportJobData = {
      userId: '550e8400-e29b-41d4-a716-446655440000',
      sourceSlug: 'test-shape',
      exportJobId: '660e8400-e29b-41d4-a716-446655440000',
    };

    it('should validate a valid export job', () => {
      const result = shapesExportJobDataSchema.safeParse(validJobData);
      expect(result.success).toBe(true);
    });

    it('should reject job with non-UUID userId', () => {
      const invalidJob = { ...validJobData, userId: 'not-a-uuid' };
      const result = shapesExportJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });

    it('should reject job missing required fields', () => {
      const invalidJob = { userId: validJobData.userId };
      const result = shapesExportJobDataSchema.safeParse(invalidJob);
      expect(result.success).toBe(false);
    });
  });

  describe('Schema Validation - Shapes Export Result', () => {
    it('should validate a successful export result', () => {
      const validResult: ShapesExportJobResult = {
        success: true,
        fileSizeBytes: 1048576,
        memoriesCount: 150,
        storiesCount: 5,
      };

      const result = shapesExportResultSchema.safeParse(validResult);
      expect(result.success).toBe(true);
    });

    it('should validate a failed export result', () => {
      const failedResult: ShapesExportJobResult = {
        success: false,
        fileSizeBytes: 0,
        memoriesCount: 0,
        storiesCount: 0,
        error: 'No shapes.inc credentials found.',
      };

      const result = shapesExportResultSchema.safeParse(failedResult);
      expect(result.success).toBe(true);
    });

    it('should reject result with negative memoriesCount', () => {
      const invalidResult = {
        success: true,
        fileSizeBytes: 0,
        memoriesCount: -1,
        storiesCount: 0,
      };

      const result = shapesExportResultSchema.safeParse(invalidResult);
      expect(result.success).toBe(false);
    });
  });

  describe('Retention Notify DM Job Contract', () => {
    const validPayload = {
      requestId: 'req-1',
      jobType: JobType.RetentionNotifyDm,
      responseDestination: { type: 'api' },
      runId: 'notify-2026-07-26-prod',
      notice: 'warning' as const,
      recipients: [
        {
          userId: '323e4567-e89b-42d3-a456-426614174000',
          discordUserId: '123456789012345678',
        },
      ],
    };

    it('should validate a well-formed batch', () => {
      expect(retentionNotifyDmJobDataSchema.safeParse(validPayload).success).toBe(true);
    });

    it('should reject an empty recipients array', () => {
      expect(
        retentionNotifyDmJobDataSchema.safeParse({ ...validPayload, recipients: [] }).success
      ).toBe(false);
    });

    it('should cap a batch at 50 recipients (the enqueue batch size)', () => {
      const oversized = Array.from({ length: 51 }, (_, i) => ({
        userId: `323e4567-e89b-42d3-a456-4266141740${String(i).padStart(2, '0')}`,
        discordUserId: '123456789012345678',
      }));
      expect(
        retentionNotifyDmJobDataSchema.safeParse({ ...validPayload, recipients: oversized }).success
      ).toBe(false);
    });

    it('should reject a payload with no notice kind', () => {
      const { notice: _notice, ...withoutNotice } = validPayload;
      expect(retentionNotifyDmJobDataSchema.safeParse(withoutNotice).success).toBe(false);
    });

    it('should survive the Zod strip: notice and a reminder recipient notifiedAt', () => {
      const reminderPayload = {
        ...validPayload,
        notice: 'reminder' as const,
        recipients: [
          {
            userId: '323e4567-e89b-42d3-a456-426614174000',
            discordUserId: '123456789012345678',
            notifiedAt: '2026-08-01T00:00:00.000Z',
          },
        ],
      };
      const result = retentionNotifyDmJobDataSchema.safeParse(reminderPayload);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.notice).toBe('reminder');
        expect(result.data.recipients[0]?.notifiedAt).toBe('2026-08-01T00:00:00.000Z');
      }
    });

    it('should participate in the discriminated union', () => {
      expect(anyJobDataSchema.safeParse(validPayload).success).toBe(true);
    });
  });

  describe('Catalog Drift Alert Job Contract', () => {
    const validPayload = {
      requestId: 'catalog-drift-2026-01-01T00-00-00.000Z',
      jobType: JobType.CatalogDriftAlert,
      responseDestination: { type: 'api' },
      drifts: [
        {
          configId: '123e4567-e89b-42d3-a456-426614174000',
          configName: 'Free Guest Default',
          modelId: 'qwen/qwen3.8-27b:free',
          kind: 'free-default' as const,
        },
        {
          configId: '223e4567-e89b-42d3-a456-426614174000',
          configName: 'Shared Vision Preset',
          modelId: 'openrouter/vision-old',
          kind: 'global' as const,
        },
      ],
    };

    it('should validate a well-formed batched drift list', () => {
      expect(catalogDriftAlertJobDataSchema.safeParse(validPayload).success).toBe(true);
    });

    it('should reject an empty drifts array (a cycle with no drift enqueues nothing)', () => {
      expect(
        catalogDriftAlertJobDataSchema.safeParse({ ...validPayload, drifts: [] }).success
      ).toBe(false);
    });

    it('should reject an unknown kind', () => {
      expect(
        catalogDriftAlertJobDataSchema.safeParse({
          ...validPayload,
          drifts: [{ ...validPayload.drifts[0], kind: 'tts' }],
        }).success
      ).toBe(false);
    });

    it('should cap a batch at the checker candidate ceiling (4 pointers + isGlobal take-100)', () => {
      const oversized = Array.from({ length: 105 }, () => validPayload.drifts[0]);
      expect(
        catalogDriftAlertJobDataSchema.safeParse({ ...validPayload, drifts: oversized }).success
      ).toBe(false);
    });

    it('should participate in the discriminated union', () => {
      expect(anyJobDataSchema.safeParse(validPayload).success).toBe(true);
    });
  });

  describe('Owner Alert Job Contract', () => {
    const validPayload = {
      requestId: 'owner-alert-1',
      jobType: JobType.OwnerAlert,
      responseDestination: { type: 'api' },
      alertKey: 'pending-memories-stuck',
      title: 'Failed memory stores are stuck',
      description: 'Some rows are stuck.',
      fields: [{ name: 'Stuck rows', value: '3' }],
    };

    it('should validate a well-formed alert', () => {
      expect(ownerAlertJobDataSchema.safeParse(validPayload).success).toBe(true);
    });

    it('should default fields to an empty array', () => {
      const { fields: _fields, ...withoutFields } = validPayload;
      const result = ownerAlertJobDataSchema.safeParse(withoutFields);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.fields).toEqual([]);
      }
    });

    it('should reject an empty alertKey', () => {
      expect(ownerAlertJobDataSchema.safeParse({ ...validPayload, alertKey: '' }).success).toBe(
        false
      );
    });

    it('should reject more than 10 fields', () => {
      const fields = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, value: 'v' }));
      expect(ownerAlertJobDataSchema.safeParse({ ...validPayload, fields }).success).toBe(false);
    });

    it('should reject a field value over 500 characters', () => {
      const fields = [{ name: 'n', value: 'x'.repeat(501) }];
      expect(ownerAlertJobDataSchema.safeParse({ ...validPayload, fields }).success).toBe(false);
    });

    it('should participate in the discriminated union', () => {
      expect(anyJobDataSchema.safeParse(validPayload).success).toBe(true);
    });
  });

  describe('Release Broadcast DM Job Contract', () => {
    const validPayload = {
      requestId: 'req-1',
      jobType: JobType.ReleaseBroadcastDm,
      responseDestination: { type: 'api' },
      releaseId: '123e4567-e89b-42d3-a456-426614174000',
      version: 'adhoc-test',
      body: 'Release notes body',
      recipients: [
        {
          deliveryLogId: '223e4567-e89b-42d3-a456-426614174000',
          userId: '323e4567-e89b-42d3-a456-426614174000',
          discordUserId: '123456789012345678',
        },
      ],
    };

    it('should validate a well-formed batch', () => {
      expect(releaseBroadcastDmJobDataSchema.safeParse(validPayload).success).toBe(true);
    });

    it('should reject an empty recipients array', () => {
      const result = releaseBroadcastDmJobDataSchema.safeParse({
        ...validPayload,
        recipients: [],
      });
      expect(result.success).toBe(false);
    });

    it('should reject a batch over the 50-recipient cap', () => {
      const recipient = validPayload.recipients[0];
      const result = releaseBroadcastDmJobDataSchema.safeParse({
        ...validPayload,
        recipients: Array.from({ length: 51 }, () => recipient),
      });
      expect(result.success).toBe(false);
    });

    it('should reject the wrong jobType literal', () => {
      const result = releaseBroadcastDmJobDataSchema.safeParse({
        ...validPayload,
        jobType: JobType.FactExtraction,
      });
      expect(result.success).toBe(false);
    });

    it('should reject a non-uuid releaseId', () => {
      const result = releaseBroadcastDmJobDataSchema.safeParse({
        ...validPayload,
        releaseId: 'not-a-uuid',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('TTS Regenerate Job Contract', () => {
    const validPayload: TtsRegenerateJobData = {
      requestId: 'req-tts-regen-1',
      jobType: JobType.TtsRegenerate,
      responseDestination: { type: 'api' },
      text: 'The edited reply text.',
      userId: '900000000000000001',
      payerUserId: '900000000000000002',
      personalityId: '8d4f2a88-0000-4000-8000-00000000f003',
      channelId: '123456789012345671',
    };

    it('rejects a missing payerUserId (nobody to resolve audio keys for)', () => {
      const { payerUserId: _omitted, ...withoutPayer } = validPayload;
      expect(ttsRegenerateJobDataSchema.safeParse(withoutPayer).success).toBe(false);
    });

    it('rejects an empty payerUserId', () => {
      const result = ttsRegenerateJobDataSchema.safeParse({ ...validPayload, payerUserId: '' });
      expect(result.success).toBe(false);
    });

    it('rejects a missing channelId (the channel-scoped voice gate needs it)', () => {
      const { channelId: _omitted, ...withoutChannel } = validPayload;
      expect(ttsRegenerateJobDataSchema.safeParse(withoutChannel).success).toBe(false);
    });

    it('accepts a valid TTS regenerate payload', () => {
      const result = ttsRegenerateJobDataSchema.safeParse(validPayload);
      expect(result.success).toBe(true);
    });

    it('rejects an empty text (the gateway derives it server-side, never empty)', () => {
      const result = ttsRegenerateJobDataSchema.safeParse({ ...validPayload, text: '' });
      expect(result.success).toBe(false);
    });

    it('rejects an empty userId', () => {
      const result = ttsRegenerateJobDataSchema.safeParse({ ...validPayload, userId: '' });
      expect(result.success).toBe(false);
    });

    it('rejects an empty personalityId', () => {
      const result = ttsRegenerateJobDataSchema.safeParse({ ...validPayload, personalityId: '' });
      expect(result.success).toBe(false);
    });

    it('rejects the wrong jobType literal', () => {
      const result = ttsRegenerateJobDataSchema.safeParse({
        ...validPayload,
        jobType: JobType.AudioTranscription,
      });
      expect(result.success).toBe(false);
    });
  });

  describe('Job Schema Coverage Enforcement', () => {
    /**
     * ENFORCEMENT: Every JobType enum value MUST have a corresponding Zod schema.
     * This test prevents adding new job types without defining their contract schemas.
     *
     * If this test fails, you need to:
     * 1. Create a Zod schema for your new job type (in jobs.ts or its own file)
     * 2. Add it to JOB_DATA_SCHEMAS below
     * 3. Add contract tests above
     */
    const JOB_DATA_SCHEMAS: Record<string, unknown> = {
      [JobType.AudioTranscription]: audioTranscriptionJobDataSchema,
      [JobType.ImageDescription]: imageDescriptionJobDataSchema,
      [JobType.LLMGeneration]: llmGenerationJobDataSchema,
      [JobType.ShapesImport]: shapesImportJobDataSchema,
      [JobType.ShapesExport]: shapesExportJobDataSchema,
      [JobType.AccountExport]: accountExportJobDataSchema,
      [JobType.FactExtraction]: factExtractionJobDataSchema,
      [JobType.ReleaseBroadcastDm]: releaseBroadcastDmJobDataSchema,
      [JobType.RetentionNotifyDm]: retentionNotifyDmJobDataSchema,
      [JobType.CatalogDriftAlert]: catalogDriftAlertJobDataSchema,
      [JobType.OwnerAlert]: ownerAlertJobDataSchema,
      [JobType.ArchiveSummary]: archiveSummaryJobDataSchema,
      [JobType.TtsRegenerate]: ttsRegenerateJobDataSchema,
    };

    it('should have a Zod data schema for every JobType enum value', () => {
      const allJobTypes = Object.values(JobType);
      const coveredJobTypes = Object.keys(JOB_DATA_SCHEMAS);

      const missing = allJobTypes.filter(jt => !coveredJobTypes.includes(jt));
      expect(missing).toEqual([]);
    });

    it('should not have schemas for non-existent JobType values', () => {
      const allJobTypes = new Set(Object.values(JobType) as string[]);
      const coveredJobTypes = Object.keys(JOB_DATA_SCHEMAS);

      const extra = coveredJobTypes.filter(jt => !allJobTypes.has(jt));
      expect(extra).toEqual([]);
    });
  });
});
