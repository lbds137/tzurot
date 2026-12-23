/**
 * Tests for Job Chain Orchestrator (BullMQ FlowProducer)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createJobChain, llmJobIdFor } from './jobChainOrchestrator.js';
import { flowProducer } from '../queue.js';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { JobType } from '@tzurot/common-types/constants/queue';
import { type JobContext, type ResponseDestination } from '@tzurot/common-types/types/jobs';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { LlmConfigResolver, VisionConfigResolver } from '@tzurot/config-resolver';

// Mock the queue (flowProducer for job dependencies)
const mockGetSystemSetting = vi.hoisted(() => vi.fn(() => true));
vi.mock('@tzurot/common-types/services/stickerVisionGate', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/services/stickerVisionGate')
  >('@tzurot/common-types/services/stickerVisionGate');
  return {
    ...actual,
    // Exercise the REAL filter, only the setting read is controlled.
    filterStickersBySetting: <T extends { isSticker?: boolean }>(a: T[]): T[] =>
      actual.keepStickersIf(mockGetSystemSetting(), a),
  };
});

// Every module in this file's import graph shares one logger, so a test can
// assert the fields of a log line the orchestrator emits.
const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
// The module's only export is createLogger, so nothing remains to pass through.
vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

vi.mock('../queue.js', () => ({
  flowProducer: {
    add: vi.fn(),
  },
}));

// Mock getConfig
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({ QUEUE_NAME: 'test-queue' }),
  };
});

describe('llmJobIdFor', () => {
  // Pinned here, next to the derivation's own call site, rather than only
  // through the route test: the helper exists so the dedup reservation and the
  // enqueued job share ONE derivation, and that contract should survive any
  // change to how generate.test.ts mocks this module.
  it('is the literal wire form the reservation records', () => {
    expect(llmJobIdFor('abc')).toBe('llm-abc');
  });
});

describe('jobChainOrchestrator (FlowProducer)', () => {
  const mockPersonality: LoadedPersonality = {
    id: 'test-id',
    name: 'TestBot',
    displayName: 'Test Bot',
    slug: 'testbot',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'Test prompt',
    model: 'test-model',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 1000,
    contextWindowTokens: 4096,
    characterInfo: 'Test character',
    personalityTraits: 'Test traits',
    voiceEnabled: false,
  };

  const mockResponseDestination: ResponseDestination = {
    type: 'discord',
    channelId: 'channel-123',
    webhookUrl: 'https://discord.com/api/webhooks/test',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Default mock: flowProducer.add returns parent job + children
    (flowProducer.add as any).mockResolvedValue({
      job: { id: 'llm-job-123' },
      children: [],
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('empty attachments edge case', () => {
    it('should create flow with LLM job only (no children) when attachments array is empty', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        attachments: [], // Empty array
      };

      const jobId = await createJobChain({
        requestId: 'req-123',
        personality: mockPersonality,
        message: 'Hello',
        context,
        responseDestination: mockResponseDestination,
      });

      // Should create flow with NO children (LLM only)
      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      expect(flowProducer.add).toHaveBeenCalledWith(
        expect.objectContaining({
          name: JobType.LLMGeneration,
          data: expect.objectContaining({
            requestId: 'req-123',
            jobType: JobType.LLMGeneration,
            personality: mockPersonality,
            message: 'Hello',
            dependencies: undefined, // No dependencies
          }),
          queueName: 'test-queue',
          children: undefined, // No child jobs
        })
      );

      expect(jobId).toBe('llm-job-123');
    });

    it('should create flow with LLM job only when attachments is undefined', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        // attachments not provided
      };

      const jobId = await createJobChain({
        requestId: 'req-456',
        personality: mockPersonality,
        message: 'Hello',
        context,
        responseDestination: mockResponseDestination,
      });

      // Should create flow with NO children
      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const call = (flowProducer.add as any).mock.calls[0][0];
      expect(call.children).toBeUndefined();

      expect(jobId).toBe('llm-job-123');
    });
  });

  describe('turn mode', () => {
    it('hands the flow the job turn mode and each skipped entry its own', async () => {
      const turnMode = { usesPast: true, leavesTrace: true, knowsYou: true };
      const skippedMessages = [
        {
          messageId: 'msg-1',
          authorId: 'user-1',
          turnMode: { usesPast: false, leavesTrace: true, knowsYou: true },
        },
        {
          messageId: 'msg-2',
          authorId: 'user-2',
          turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
        },
      ];

      await createJobChain({
        requestId: 'req-mode',
        personality: mockPersonality,
        message: 'Hello',
        context: {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          channelId: 'channel-123',
          turnMode,
          skippedMessages,
        },
        responseDestination: mockResponseDestination,
      });

      const call = vi.mocked(flowProducer.add).mock.calls[0]?.[0];
      expect(call?.data.context.turnMode).toEqual(turnMode);
      expect(call?.data.context.skippedMessages).toEqual(skippedMessages);
    });
  });

  describe('with attachments', () => {
    it('does NOT queue an ImageDescription job for a sticker when the switch is off', async () => {
      // The spend is committed HERE, not in ai-worker: this child job runs to
      // completion before the generation job starts, so a filter downstream
      // would only discard a description already paid for. If this regresses,
      // `stickerVisionEnabled` silently becomes a display toggle that still bills.
      mockGetSystemSetting.mockReturnValueOnce(false);

      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        attachments: [
          {
            url: 'https://example.com/sticker.png',
            name: 'partyblob',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 2048,
            isSticker: true,
          },
        ],
      };

      await createJobChain({
        requestId: 'req-sticker-off',
        personality: mockPersonality,
        message: 'what is that',
        context,
        responseDestination: mockResponseDestination,
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.children ?? []).toHaveLength(0);
      expect(flowCall.data.dependencies ?? []).toHaveLength(0);
    });

    it('DOES queue an ImageDescription job for a sticker when the switch is on', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        attachments: [
          {
            url: 'https://example.com/sticker.png',
            name: 'partyblob',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 2048,
            isSticker: true,
          },
        ],
      };

      await createJobChain({
        requestId: 'req-sticker-on',
        personality: mockPersonality,
        message: 'what is that',
        context,
        responseDestination: mockResponseDestination,
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.children).toHaveLength(1);
      expect(flowCall.children[0].name).toBe(JobType.ImageDescription);
    });

    it('should create flow with preprocessing children and LLM parent', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        attachments: [
          {
            url: 'https://example.com/audio.ogg',
            name: 'audio.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
            size: 1024,
          },
          {
            url: 'https://example.com/image.png',
            name: 'image.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 2048,
          },
        ],
      };

      const jobId = await createJobChain({
        requestId: 'req-789',
        personality: mockPersonality,
        message: 'What is this?',
        context,
        responseDestination: mockResponseDestination,
      });

      // Should create ONE flow with 2 children (audio + image)
      expect(flowProducer.add).toHaveBeenCalledTimes(1);

      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // Check parent job (LLM)
      expect(flowCall.name).toBe(JobType.LLMGeneration);
      expect(flowCall.data.jobType).toBe(JobType.LLMGeneration);
      expect(flowCall.data.dependencies).toHaveLength(2);

      // Check children (preprocessing jobs)
      expect(flowCall.children).toHaveLength(2);
      expect(flowCall.children[0].name).toBe(JobType.AudioTranscription);
      expect(flowCall.children[1].name).toBe(JobType.ImageDescription);

      expect(jobId).toBe('llm-job-123');
    });

    it('should handle multiple audio attachments', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        attachments: [
          {
            url: 'https://example.com/audio1.ogg',
            name: 'audio1.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
            size: 1024,
          },
          {
            url: 'https://example.com/audio2.ogg',
            name: 'audio2.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
            size: 1024,
          },
        ],
      };

      await createJobChain({
        requestId: 'req-multi',
        personality: mockPersonality,
        message: 'Transcribe these',
        context,
        responseDestination: mockResponseDestination,
      });

      // Should create flow with 2 audio children
      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      expect(flowCall.children).toHaveLength(2);
      expect(flowCall.children.every((c: any) => c.name === JobType.AudioTranscription)).toBe(true);
    });

    it('should handle only image attachments (no audio)', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        attachments: [
          {
            url: 'https://example.com/image.png',
            name: 'image.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 2048,
          },
        ],
      };

      await createJobChain({
        requestId: 'req-img-only',
        personality: mockPersonality,
        message: "What's this?",
        context,
        responseDestination: mockResponseDestination,
      });

      // Should create flow with 1 image child
      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      expect(flowCall.children).toHaveLength(1);
      expect(flowCall.children[0].name).toBe(JobType.ImageDescription);
    });
  });

  describe('FlowProducer guarantees', () => {
    it('should create flow that ensures children complete before parent', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        attachments: [
          {
            url: 'https://example.com/image.png',
            name: 'image.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 2048,
          },
        ],
      };

      await createJobChain({
        requestId: 'req-flow',
        personality: mockPersonality,
        message: "What's this?",
        context,
        responseDestination: mockResponseDestination,
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // FlowProducer structure guarantees children run first
      expect(flowCall).toHaveProperty('children');
      expect(flowCall).toHaveProperty('data');
      expect(flowCall).toHaveProperty('name', JobType.LLMGeneration);

      // Parent has dependency metadata for accessing child results
      expect(flowCall.data.dependencies).toBeDefined();
      expect(flowCall.data.dependencies[0]).toHaveProperty('jobId');
      expect(flowCall.data.dependencies[0]).toHaveProperty('resultKey');
    });

    it('sets ignoreDependencyOnFailure on direct audio and image children (not on the parent)', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'direct attachments' },
        userId: 'user-123',
        channelId: 'channel-123',
        attachments: [
          {
            url: 'https://example.com/audio.ogg',
            name: 'audio.ogg',
            contentType: CONTENT_TYPES.AUDIO_OGG,
            size: 1024,
            isVoiceMessage: true,
          },
          {
            url: 'https://example.com/image.png',
            name: 'image.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 2048,
          },
        ],
      };

      await createJobChain({
        requestId: 'req-direct-idof',
        personality: mockPersonality,
        message: 'direct attachments',
        context,
        responseDestination: mockResponseDestination,
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.opts).toEqual({ jobId: 'llm-req-direct-idof' });
      expect(flowCall.children).toHaveLength(2);
      for (const child of flowCall.children) {
        expect(child.opts?.ignoreDependencyOnFailure).toBe(true);
      }
    });

    it('sets ignoreDependencyOnFailure on referenced-message audio and image children', async () => {
      const context: JobContext = {
        kind: 'envelope',
        userId: 'user-123',
        channelId: 'channel-123',
        rawAssemblyInputs: {
          rawMessageContent: 'ref attachments',
          rawReferencedMessages: [
            {
              referenceNumber: 1,
              discordMessageId: '100000000000000001',
              discordUserId: '200000000000000001',
              authorDisplayName: 'Ref User',
              authorUsername: 'refuser',
              timestamp: '2025-11-30T00:00:00Z',
              locationContext: 'Test Guild > #general',
              content: 'audio and image',
              embeds: '',
              attachments: [
                {
                  url: 'https://example.com/ref-voice.ogg',
                  name: 'ref-voice.ogg',
                  contentType: CONTENT_TYPES.AUDIO_OGG,
                  size: 1024,
                  isVoiceMessage: true,
                },
                {
                  url: 'https://example.com/ref-image.png',
                  name: 'ref-image.png',
                  contentType: CONTENT_TYPES.IMAGE_PNG,
                  size: 2048,
                },
              ],
            },
          ],
        },
      };

      await createJobChain({
        requestId: 'req-ref-idof',
        personality: mockPersonality,
        message: 'ref attachments',
        context,
        responseDestination: mockResponseDestination,
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.children).toHaveLength(2);
      for (const child of flowCall.children) {
        expect(child.opts?.ignoreDependencyOnFailure).toBe(true);
      }
    });
  });

  describe('Runtime Validation', () => {
    describe('LLM Generation Job Validation', () => {
      it('should reject job with missing displayName in personality', async () => {
        const inmockPersonality = {
          ...mockPersonality,
          displayName: undefined, // Missing required field
        };

        await expect(
          createJobChain({
            requestId: 'test-123',
            personality: inmockPersonality as any,
            message: 'Test message',
            context: {
              kind: 'envelope' as const,
              rawAssemblyInputs: { rawMessageContent: 'hello' },
              userId: 'user-123',
              userName: 'User',
              channelId: 'channel-123',
            },
            responseDestination: {
              type: 'discord',
              channelId: 'channel-123',
            },
          })
        ).rejects.toThrow(/validation failed/i);
      });

      it('should reject job with missing contextWindowTokens', async () => {
        const inmockPersonality = {
          ...mockPersonality,
          contextWindowTokens: undefined, // Missing required field
        };

        await expect(
          createJobChain({
            requestId: 'test-123',
            personality: inmockPersonality as any,
            message: 'Test message',
            context: {
              kind: 'envelope' as const,
              rawAssemblyInputs: { rawMessageContent: 'hello' },
              userId: 'user-123',
              channelId: 'channel-123',
            },
            responseDestination: {
              type: 'discord',
              channelId: 'channel-123',
            },
          })
        ).rejects.toThrow(/validation failed/i);
      });

      it('should reject job with missing characterInfo', async () => {
        const inmockPersonality = {
          ...mockPersonality,
          characterInfo: undefined, // Missing required field
        };

        await expect(
          createJobChain({
            requestId: 'test-123',
            personality: inmockPersonality as any,
            message: 'Test message',
            context: {
              kind: 'envelope' as const,
              rawAssemblyInputs: { rawMessageContent: 'hello' },
              userId: 'user-123',
              channelId: 'channel-123',
            },
            responseDestination: {
              type: 'discord',
              channelId: 'channel-123',
            },
          })
        ).rejects.toThrow(/validation failed/i);
      });

      it('should reject job with missing personalityTraits', async () => {
        const inmockPersonality = {
          ...mockPersonality,
          personalityTraits: undefined, // Missing required field
        };

        await expect(
          createJobChain({
            requestId: 'test-123',
            personality: inmockPersonality as any,
            message: 'Test message',
            context: {
              kind: 'envelope' as const,
              rawAssemblyInputs: { rawMessageContent: 'hello' },
              userId: 'user-123',
              channelId: 'channel-123',
            },
            responseDestination: {
              type: 'discord',
              channelId: 'channel-123',
            },
          })
        ).rejects.toThrow(/validation failed/i);
      });

      it('should accept valid LLM generation job', async () => {
        const jobId = await createJobChain({
          requestId: 'test-123',
          personality: mockPersonality,
          message: 'Test message',
          context: {
            kind: 'envelope' as const,
            rawAssemblyInputs: { rawMessageContent: 'hello' },
            userId: 'user-123',
            userName: 'User',
            channelId: 'channel-123',
          },
          responseDestination: {
            type: 'discord',
            channelId: 'channel-123',
          },
        });

        // Should return job ID without throwing
        expect(jobId).toBe('llm-job-123');
      });
    });

    describe('Image Description Job Validation', () => {
      it('should NOT create image job with empty attachments array', async () => {
        await createJobChain({
          requestId: 'test-123',
          personality: mockPersonality,
          message: 'Test',
          context: {
            kind: 'envelope' as const,
            rawAssemblyInputs: { rawMessageContent: 'hello' },
            userId: 'user-123',
            channelId: 'channel-123',
            attachments: [], // Empty - no image job should be created
          },
          responseDestination: {
            type: 'discord',
            channelId: 'channel-123',
          },
        });

        // Verify flowProducer was called without image children
        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toBeUndefined();
      });

      it('should create image job with valid attachments', async () => {
        await createJobChain({
          requestId: 'test-123',
          personality: mockPersonality,
          message: 'Test',
          context: {
            kind: 'envelope' as const,
            rawAssemblyInputs: { rawMessageContent: 'hello' },
            userId: 'user-123',
            channelId: 'channel-123',
            attachments: [
              {
                url: 'https://example.com/image.png',
                contentType: 'image/png',
                name: 'image.png',
                size: 1024,
              },
            ],
          },
          responseDestination: {
            type: 'discord',
            channelId: 'channel-123',
          },
        });

        // Verify image job was created as child
        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toBeDefined();
        expect(flowCall.children.length).toBeGreaterThan(0);
        const imageJob = flowCall.children.find(
          (child: any) => child.name === JobType.ImageDescription
        );
        expect(imageJob).toBeDefined();
        expect(imageJob.data.attachments).toHaveLength(1);
      });
    });

    describe('Audio Transcription Job Validation', () => {
      it('should NOT create audio job with empty attachments array', async () => {
        await createJobChain({
          requestId: 'test-123',
          personality: mockPersonality,
          message: 'Test',
          context: {
            kind: 'envelope' as const,
            rawAssemblyInputs: { rawMessageContent: 'hello' },
            userId: 'user-123',
            channelId: 'channel-123',
            attachments: [], // Empty - no audio job should be created
          },
          responseDestination: {
            type: 'discord',
            channelId: 'channel-123',
          },
        });

        // Verify flowProducer was called without audio children
        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toBeUndefined();
      });

      it('should create audio job with valid voice attachment', async () => {
        await createJobChain({
          requestId: 'test-123',
          personality: mockPersonality,
          message: 'Test',
          context: {
            kind: 'envelope' as const,
            rawAssemblyInputs: { rawMessageContent: 'hello' },
            userId: 'user-123',
            channelId: 'channel-123',
            attachments: [
              {
                url: 'https://example.com/audio.ogg',
                contentType: 'audio/ogg',
                name: 'audio.ogg',
                size: 2048,
                isVoiceMessage: true,
              },
            ],
          },
          responseDestination: {
            type: 'discord',
            channelId: 'channel-123',
          },
        });

        // Verify audio job was created as child
        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toBeDefined();
        expect(flowCall.children.length).toBeGreaterThan(0);
        const audioJob = flowCall.children.find(
          (child: any) => child.name === JobType.AudioTranscription
        );
        expect(audioJob).toBeDefined();
        expect(audioJob.data.attachment.isVoiceMessage).toBe(true);
      });
    });
  });

  describe('reroll payer on preprocessing children', () => {
    const attachments = (prefix: string) => [
      {
        url: `https://example.com/${prefix}-voice.ogg`,
        name: `${prefix}-voice.ogg`,
        contentType: CONTENT_TYPES.AUDIO_OGG,
        size: 1024,
        isVoiceMessage: true,
      },
      {
        url: `https://example.com/${prefix}-image.png`,
        name: `${prefix}-image.png`,
        contentType: CONTENT_TYPES.IMAGE_PNG,
        size: 2048,
      },
    ];

    const buildContext = (reroll: JobContext['reroll']): JobContext => ({
      kind: 'envelope',
      userId: 'user-123',
      channelId: 'channel-123',
      attachments: attachments('direct'),
      rawAssemblyInputs: {
        rawMessageContent: 'hello',
        rawReferencedMessages: [
          {
            referenceNumber: 1,
            discordMessageId: '100000000000000001',
            discordUserId: '200000000000000001',
            authorDisplayName: 'Ref User',
            authorUsername: 'refuser',
            timestamp: '2025-11-30T00:00:00Z',
            locationContext: 'Test Guild > #general',
            content: 'audio and image',
            embeds: '',
            attachments: attachments('ref'),
          },
        ],
      },
      reroll,
    });

    const buildChildren = async (context: JobContext) => {
      await createJobChain({
        requestId: 'req-payer',
        personality: mockPersonality,
        message: 'hello',
        context,
        responseDestination: mockResponseDestination,
      });
      return (flowProducer.add as any).mock.calls[0][0];
    };

    it('puts the payer on every child while userId and result keys stay the author', async () => {
      const flowCall = await buildChildren(
        buildContext({ rowId: 'row-1', attemptId: 'attempt-1', payerUserId: 'operator-999' })
      );

      expect(flowCall.children).toHaveLength(4);
      for (const child of flowCall.children) {
        expect(child.data.context).toEqual({
          userId: 'user-123',
          channelId: 'channel-123',
          payerUserId: 'operator-999',
        });
      }
      expect(flowCall.data.dependencies).toHaveLength(4);
      for (const dependency of flowCall.data.dependencies) {
        expect(dependency.resultKey).toContain(`user-123:${dependency.jobId}`);
      }
      expect(flowCall.data.context.userId).toBe('user-123');
    });

    it('adds no payerUserId key to the children of an ordinary turn', async () => {
      const flowCall = await buildChildren(buildContext(undefined));

      expect(flowCall.children).toHaveLength(4);
      for (const child of flowCall.children) {
        expect(child.data.context).not.toHaveProperty('payerUserId');
      }
    });
  });

  describe('referenced message attachment preprocessing', () => {
    // Helper to create valid referenced message
    const createReferencedMessage = (
      referenceNumber: number,
      overrides: Partial<{
        content: string;
        attachments: any[];
        authorRole: 'user' | 'assistant' | 'bot';
      }> = {}
    ) => ({
      referenceNumber,
      discordMessageId: `discord-msg-${referenceNumber}`,
      discordUserId: `discord-user-${referenceNumber}`,
      authorDisplayName: `Test User ${referenceNumber}`,
      authorUsername: `testuser${referenceNumber}`,
      timestamp: '2025-11-30T00:00:00Z',
      locationContext: 'Test Guild > #general',
      content: overrides.content ?? 'Test content',
      embeds: '', // Required field
      attachments: overrides.attachments,
      authorRole: overrides.authorRole,
    });

    it('should create image preprocessing job for referenced message images', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        referencedMessages: [
          createReferencedMessage(1, {
            content: 'Check out this image!',
            attachments: [
              {
                url: 'https://example.com/ref-image.png',
                name: 'ref-image.png',
                contentType: CONTENT_TYPES.IMAGE_PNG,
                size: 2048,
              },
            ],
          }),
        ],
      };

      await createJobChain({
        requestId: 'req-ref-img',
        personality: mockPersonality,
        message: 'What is in this image?',
        context,
        responseDestination: mockResponseDestination,
      });

      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // Should have 1 image child job for referenced message
      expect(flowCall.children).toHaveLength(1);
      expect(flowCall.children[0].name).toBe(JobType.ImageDescription);
      expect(flowCall.children[0].data.sourceReferenceNumber).toBe(1);
      expect(flowCall.children[0].data.attachments).toHaveLength(1);

      // LLM parent should have dependency with sourceReferenceNumber tracking
      expect(flowCall.data.dependencies).toHaveLength(1);
    });

    it('should create the referenced-image job from the raw envelope when referencedMessages is dropped (thin payload)', async () => {
      // Thin (kind:'envelope') payload: the bot omits context.referencedMessages
      // and ships the same snapshot on rawAssemblyInputs.rawReferencedMessages.
      // The gateway must still spawn the referenced image's vision job — without
      // this, a reply/link to an image goes undescribed under thin (regression
      // that shipped because this case wasn't covered).
      const context: JobContext = {
        kind: 'envelope',
        userId: 'user-123',
        channelId: 'channel-123',
        rawAssemblyInputs: {
          rawMessageContent: 'What is in this image?',
          rawReferencedMessages: [
            createReferencedMessage(1, {
              content: 'Check out this image!',
              attachments: [
                {
                  url: 'https://example.com/ref-image.png',
                  name: 'ref-image.png',
                  contentType: CONTENT_TYPES.IMAGE_PNG,
                  size: 2048,
                },
              ],
            }),
          ],
        },
      } as JobContext;

      await createJobChain({
        requestId: 'req-ref-img-thin',
        personality: mockPersonality,
        message: 'What is in this image?',
        context,
        responseDestination: mockResponseDestination,
      });

      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.children).toHaveLength(1);
      expect(flowCall.children[0].name).toBe(JobType.ImageDescription);
      expect(flowCall.children[0].data.sourceReferenceNumber).toBe(1);
      expect(flowCall.children[0].data.attachments).toHaveLength(1);
      expect(flowCall.data.dependencies).toHaveLength(1);
    });

    it('should create the referenced-audio job from the raw envelope under thin payload', async () => {
      // Same fallback as the image case — the ?? in createJobChain is
      // attachment-type-agnostic, so referenced voice messages must also
      // transcribe under thin (kind:'envelope', referencedMessages dropped).
      const context: JobContext = {
        kind: 'envelope',
        userId: 'user-123',
        channelId: 'channel-123',
        rawAssemblyInputs: {
          rawMessageContent: 'What did they say?',
          rawReferencedMessages: [
            createReferencedMessage(1, {
              content: 'Listen to this!',
              attachments: [
                {
                  url: 'https://example.com/ref-voice.ogg',
                  name: 'ref-voice.ogg',
                  contentType: CONTENT_TYPES.AUDIO_OGG,
                  size: 1024,
                  isVoiceMessage: true,
                  duration: 5,
                },
              ],
            }),
          ],
        },
      } as JobContext;

      await createJobChain({
        requestId: 'req-ref-audio-thin',
        personality: mockPersonality,
        message: 'What did they say?',
        context,
        responseDestination: mockResponseDestination,
      });

      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.children).toHaveLength(1);
      expect(flowCall.children[0].name).toBe(JobType.AudioTranscription);
      expect(flowCall.children[0].data.sourceReferenceNumber).toBe(1);
      expect(flowCall.children[0].data.attachment.isVoiceMessage).toBe(true);
      expect(flowCall.data.dependencies).toHaveLength(1);
    });

    it('should create audio preprocessing job for referenced message voice messages', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        referencedMessages: [
          createReferencedMessage(1, {
            content: 'Listen to this!',
            attachments: [
              {
                url: 'https://example.com/ref-voice.ogg',
                name: 'ref-voice.ogg',
                contentType: CONTENT_TYPES.AUDIO_OGG,
                size: 1024,
                isVoiceMessage: true,
                duration: 5,
              },
            ],
          }),
        ],
      };

      await createJobChain({
        requestId: 'req-ref-audio',
        personality: mockPersonality,
        message: 'What did they say?',
        context,
        responseDestination: mockResponseDestination,
      });

      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // Should have 1 audio child job for referenced message
      expect(flowCall.children).toHaveLength(1);
      expect(flowCall.children[0].name).toBe(JobType.AudioTranscription);
      expect(flowCall.children[0].data.sourceReferenceNumber).toBe(1);
      expect(flowCall.children[0].data.attachment.isVoiceMessage).toBe(true);
    });

    it('should create multiple preprocessing jobs for referenced message with mixed attachments', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        referencedMessages: [
          createReferencedMessage(1, {
            content: 'Check this out!',
            attachments: [
              {
                url: 'https://example.com/ref-image.png',
                name: 'ref-image.png',
                contentType: CONTENT_TYPES.IMAGE_PNG,
                size: 2048,
              },
              {
                url: 'https://example.com/ref-voice.ogg',
                name: 'ref-voice.ogg',
                contentType: CONTENT_TYPES.AUDIO_OGG,
                size: 1024,
                isVoiceMessage: true,
                duration: 3,
              },
            ],
          }),
        ],
      };

      await createJobChain({
        requestId: 'req-ref-mixed',
        personality: mockPersonality,
        message: 'What is this about?',
        context,
        responseDestination: mockResponseDestination,
      });

      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // Should have 2 children: 1 audio + 1 image (both from same referenced message)
      expect(flowCall.children).toHaveLength(2);

      const audioJob = flowCall.children.find((c: any) => c.name === JobType.AudioTranscription);
      const imageJob = flowCall.children.find((c: any) => c.name === JobType.ImageDescription);

      expect(audioJob).toBeDefined();
      expect(audioJob.data.sourceReferenceNumber).toBe(1);
      expect(imageJob).toBeDefined();
      expect(imageJob.data.sourceReferenceNumber).toBe(1);
    });

    it('should handle multiple referenced messages with attachments', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        referencedMessages: [
          createReferencedMessage(1, {
            content: 'First image',
            attachments: [
              {
                url: 'https://example.com/ref1-image.png',
                name: 'ref1-image.png',
                contentType: CONTENT_TYPES.IMAGE_PNG,
                size: 2048,
              },
            ],
          }),
          createReferencedMessage(2, {
            content: 'Second image',
            attachments: [
              {
                url: 'https://example.com/ref2-image.png',
                name: 'ref2-image.png',
                contentType: CONTENT_TYPES.IMAGE_PNG,
                size: 1024,
              },
            ],
          }),
        ],
      };

      await createJobChain({
        requestId: 'req-multi-ref',
        personality: mockPersonality,
        message: 'Compare these images',
        context,
        responseDestination: mockResponseDestination,
      });

      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // Should have 2 image child jobs (one per referenced message)
      expect(flowCall.children).toHaveLength(2);
      expect(flowCall.children.every((c: any) => c.name === JobType.ImageDescription)).toBe(true);

      // Verify different sourceReferenceNumbers
      const ref1Job = flowCall.children.find((c: any) => c.data.sourceReferenceNumber === 1);
      const ref2Job = flowCall.children.find((c: any) => c.data.sourceReferenceNumber === 2);
      expect(ref1Job).toBeDefined();
      expect(ref2Job).toBeDefined();
    });

    it('should not create child jobs for referenced messages without attachments', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        referencedMessages: [
          createReferencedMessage(1, {
            content: 'Just text, no attachments',
            attachments: [], // Empty
          }),
          createReferencedMessage(2, {
            content: 'Also just text',
            // attachments undefined
          }),
        ],
      };

      await createJobChain({
        requestId: 'req-no-ref-attach',
        personality: mockPersonality,
        message: 'What about these?',
        context,
        responseDestination: mockResponseDestination,
      });

      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // Should have no children
      expect(flowCall.children).toBeUndefined();
      expect(flowCall.data.dependencies).toBeUndefined();
    });

    it('should combine direct attachments with referenced message attachments', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        // Direct attachments from user's message
        attachments: [
          {
            url: 'https://example.com/direct-image.png',
            name: 'direct-image.png',
            contentType: CONTENT_TYPES.IMAGE_PNG,
            size: 2048,
          },
        ],
        // Referenced message with its own attachment
        referencedMessages: [
          createReferencedMessage(1, {
            content: 'Referenced image',
            attachments: [
              {
                url: 'https://example.com/ref-image.png',
                name: 'ref-image.png',
                contentType: CONTENT_TYPES.IMAGE_PNG,
                size: 1024,
              },
            ],
          }),
        ],
      };

      await createJobChain({
        requestId: 'req-combined',
        personality: mockPersonality,
        message: 'Compare my image with the referenced one',
        context,
        responseDestination: mockResponseDestination,
      });

      expect(flowProducer.add).toHaveBeenCalledTimes(1);
      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // Should have 2 image child jobs: 1 direct + 1 referenced
      expect(flowCall.children).toHaveLength(2);

      // Direct attachment job should NOT have sourceReferenceNumber
      const directJob = flowCall.children.find(
        (c: any) => c.data.sourceReferenceNumber === undefined
      );
      expect(directJob).toBeDefined();
      expect(directJob.name).toBe(JobType.ImageDescription);

      // Referenced attachment job should have sourceReferenceNumber = 1
      const refJob = flowCall.children.find((c: any) => c.data.sourceReferenceNumber === 1);
      expect(refJob).toBeDefined();
      expect(refJob.name).toBe(JobType.ImageDescription);

      // LLM parent should have 2 dependencies
      expect(flowCall.data.dependencies).toHaveLength(2);
    });

    describe('own-persona-voice reference skips audio dispatch', () => {
      // A persona's own spoken delivery of its own message carries no
      // information beyond that message's text — ai-worker's render side
      // already discards the transcript for an assistant-authored reference,
      // so dispatching STT here would run and bill (or load the self-hosted
      // voice-engine) for output that's thrown away downstream.

      it('does not create an audio job for an assistant-authored voice reference, but its image sibling still dispatches', async () => {
        const context: JobContext = {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          channelId: 'channel-123',
          referencedMessages: [
            createReferencedMessage(1, {
              content: 'Own voice reply',
              authorRole: 'assistant',
              attachments: [
                {
                  url: 'https://example.com/own-voice.ogg',
                  name: 'own-voice.ogg',
                  contentType: CONTENT_TYPES.AUDIO_OGG,
                  size: 1024,
                  isVoiceMessage: true,
                  duration: 5,
                },
                {
                  url: 'https://example.com/own-image.png',
                  name: 'own-image.png',
                  contentType: CONTENT_TYPES.IMAGE_PNG,
                  size: 2048,
                },
              ],
            }),
          ],
        };

        await createJobChain({
          requestId: 'req-own-voice-skip',
          personality: mockPersonality,
          message: 'What did the persona say?',
          context,
          responseDestination: mockResponseDestination,
        });

        expect(flowProducer.add).toHaveBeenCalledTimes(1);
        const flowCall = (flowProducer.add as any).mock.calls[0][0];

        // Only the image job survives — no AudioTranscription child.
        expect(flowCall.children).toHaveLength(1);
        expect(flowCall.children[0].name).toBe(JobType.ImageDescription);
        expect(flowCall.children.some((c: any) => c.name === JobType.AudioTranscription)).toBe(
          false
        );
      });

      it.each([
        ['user' as const, 'a human-authored reference'],
        [undefined, 'a reference with no authorRole stamp at all'],
      ])('still creates the audio job for %s (%s)', async (authorRole, _reason) => {
        const context: JobContext = {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          channelId: 'channel-123',
          referencedMessages: [
            createReferencedMessage(1, {
              content: 'Not own voice',
              authorRole,
              attachments: [
                {
                  url: 'https://example.com/other-voice.ogg',
                  name: 'other-voice.ogg',
                  contentType: CONTENT_TYPES.AUDIO_OGG,
                  size: 1024,
                  isVoiceMessage: true,
                  duration: 5,
                },
              ],
            }),
          ],
        };

        await createJobChain({
          requestId: `req-non-own-voice-${String(authorRole)}`,
          personality: mockPersonality,
          message: 'What did they say?',
          context,
          responseDestination: mockResponseDestination,
        });

        expect(flowProducer.add).toHaveBeenCalledTimes(1);
        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toHaveLength(1);
        expect(flowCall.children[0].name).toBe(JobType.AudioTranscription);
      });

      it('also skips under the thin-envelope rawReferencedMessages fallback', async () => {
        // Same fallback the image case exercises above — the ?? in
        // collectPreprocessingJobs is attachment-type-agnostic, so the skip
        // must apply on the raw-envelope arm too, not just the assembled one.
        const context: JobContext = {
          kind: 'envelope',
          userId: 'user-123',
          channelId: 'channel-123',
          rawAssemblyInputs: {
            rawMessageContent: 'What did the persona say?',
            rawReferencedMessages: [
              createReferencedMessage(1, {
                content: 'Own voice reply',
                authorRole: 'assistant',
                attachments: [
                  {
                    url: 'https://example.com/own-voice-thin.ogg',
                    name: 'own-voice-thin.ogg',
                    contentType: CONTENT_TYPES.AUDIO_OGG,
                    size: 1024,
                    isVoiceMessage: true,
                    duration: 5,
                  },
                ],
              }),
            ],
          },
        } as JobContext;

        await createJobChain({
          requestId: 'req-own-voice-skip-thin',
          personality: mockPersonality,
          message: 'What did the persona say?',
          context,
          responseDestination: mockResponseDestination,
        });

        expect(flowProducer.add).toHaveBeenCalledTimes(1);
        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toBeUndefined();
        expect(flowCall.data.dependencies).toBeUndefined();
      });
    });

    describe('non-voice reference audio skips STT dispatch', () => {
      // ai-worker's reference renderer classifies voice on `isVoiceMessage`
      // alone, so an ordinary audio upload on a referenced message renders as a
      // bare <file/> and its transcript has nowhere to go. Dispatching STT for
      // it bills for output the prompt never shows.

      it('skips the STT job for a non-voice audio attachment on a referenced message', async () => {
        const context: JobContext = {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          channelId: 'channel-123',
          referencedMessages: [
            createReferencedMessage(1, {
              content: 'Here is a track',
              attachments: [
                {
                  url: 'https://example.com/ref-song.mp3',
                  name: 'ref-song.mp3',
                  contentType: CONTENT_TYPES.AUDIO_MP3,
                  size: 4096,
                },
              ],
            }),
          ],
        };

        await createJobChain({
          requestId: 'req-ref-music-skip',
          personality: mockPersonality,
          message: 'What is this song?',
          context,
          responseDestination: mockResponseDestination,
        });

        expect(flowProducer.add).toHaveBeenCalledTimes(1);
        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toBeUndefined();
        expect(flowCall.data.dependencies).toBeUndefined();
        expect(mockLogger.info).toHaveBeenCalledWith(
          { requestId: 'req-ref-music-skip', referenceNumber: 1, skippedCount: 1 },
          'Skipped audio transcription jobs for non-voice reference attachments'
        );
      });

      it('still dispatches STT for a real voice message on a referenced message', async () => {
        const context: JobContext = {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          channelId: 'channel-123',
          referencedMessages: [
            createReferencedMessage(1, {
              content: 'Voice note',
              attachments: [
                {
                  url: 'https://example.com/ref-note.ogg',
                  name: 'ref-note.ogg',
                  contentType: CONTENT_TYPES.AUDIO_OGG,
                  size: 1024,
                  isVoiceMessage: true,
                  duration: 5,
                },
              ],
            }),
          ],
        };

        await createJobChain({
          requestId: 'req-ref-voice-kept',
          personality: mockPersonality,
          message: 'What did they say?',
          context,
          responseDestination: mockResponseDestination,
        });

        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toHaveLength(1);
        expect(flowCall.children[0].name).toBe(JobType.AudioTranscription);
        expect(flowCall.children[0].data.attachment.url).toBe('https://example.com/ref-note.ogg');
        expect(flowCall.children[0].data.sourceReferenceNumber).toBe(1);
      });

      it('drops only the non-voice audio when a reference carries both', async () => {
        const context: JobContext = {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          channelId: 'channel-123',
          referencedMessages: [
            createReferencedMessage(1, {
              content: 'A note and a track',
              attachments: [
                {
                  url: 'https://example.com/ref-note.ogg',
                  name: 'ref-note.ogg',
                  contentType: CONTENT_TYPES.AUDIO_OGG,
                  size: 1024,
                  isVoiceMessage: true,
                  duration: 5,
                },
                {
                  url: 'https://example.com/ref-song.mp3',
                  name: 'ref-song.mp3',
                  contentType: CONTENT_TYPES.AUDIO_MP3,
                  size: 4096,
                },
              ],
            }),
          ],
        };

        await createJobChain({
          requestId: 'req-ref-mixed-audio',
          personality: mockPersonality,
          message: 'What is going on here?',
          context,
          responseDestination: mockResponseDestination,
        });

        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        const audioJobs = flowCall.children.filter(
          (c: any) => c.name === JobType.AudioTranscription
        );
        expect(audioJobs).toHaveLength(1);
        expect(audioJobs[0].data.attachment.url).toBe('https://example.com/ref-note.ogg');
      });

      it('skips under the thin-envelope rawReferencedMessages fallback too', async () => {
        const context = {
          kind: 'envelope',
          userId: 'user-123',
          channelId: 'channel-123',
          rawAssemblyInputs: {
            rawMessageContent: 'What is this song?',
            rawReferencedMessages: [
              createReferencedMessage(1, {
                content: 'Here is a track',
                attachments: [
                  {
                    url: 'https://example.com/ref-song-thin.mp3',
                    name: 'ref-song-thin.mp3',
                    contentType: CONTENT_TYPES.AUDIO_MP3,
                    size: 4096,
                  },
                ],
              }),
            ],
          },
        } as JobContext;

        await createJobChain({
          requestId: 'req-ref-music-skip-thin',
          personality: mockPersonality,
          message: 'What is this song?',
          context,
          responseDestination: mockResponseDestination,
        });

        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toBeUndefined();
        expect(flowCall.data.dependencies).toBeUndefined();
      });

      it('leaves the triggering message own non-voice audio dispatching', async () => {
        // The current-message path has a consumer for any audio transcript
        // (RAGUtils renders every AttachmentType.Audio entry), so the gate must
        // not leak onto it.
        const context: JobContext = {
          kind: 'envelope',
          rawAssemblyInputs: { rawMessageContent: 'hello' },
          userId: 'user-123',
          channelId: 'channel-123',
          attachments: [
            {
              url: 'https://example.com/own-song.mp3',
              name: 'own-song.mp3',
              contentType: CONTENT_TYPES.AUDIO_MP3,
              size: 4096,
            },
          ],
        };

        await createJobChain({
          requestId: 'req-direct-music',
          personality: mockPersonality,
          message: 'What is this song?',
          context,
          responseDestination: mockResponseDestination,
        });

        const flowCall = (flowProducer.add as any).mock.calls[0][0];
        expect(flowCall.children).toHaveLength(1);
        expect(flowCall.children[0].name).toBe(JobType.AudioTranscription);
        expect(flowCall.children[0].data.attachment.url).toBe('https://example.com/own-song.mp3');
        expect(flowCall.children[0].data.attachment.isVoiceMessage).toBeUndefined();
        expect(flowCall.children[0].data.sourceReferenceNumber).toBeUndefined();
      });
    });
  });

  describe('config resolution stamping', () => {
    const imageAttachmentContext = (): JobContext => ({
      kind: 'envelope',
      rawAssemblyInputs: { rawMessageContent: 'hello' },
      userId: 'user-123',
      channelId: 'channel-123',
      attachments: [
        {
          url: 'https://example.com/image.png',
          name: 'image.png',
          contentType: CONTENT_TYPES.IMAGE_PNG,
          size: 2048,
        },
      ],
    });

    // The text cascade (LlmConfigResolver, kind='text') stamps personality.model.
    const llmResolverReturning = (model: string, source: string): LlmConfigResolver =>
      ({
        resolveConfig: vi.fn().mockResolvedValue({ config: { model }, source }),
      }) as unknown as LlmConfigResolver;

    // The vision cascade (VisionConfigResolver, kind='vision') stamps
    // personality.visionModel INDEPENDENTLY — its config.model IS the vision model.
    // `fallbacks` seeds the two DB-default readers the stamp also consults for the
    // Phase-4 visionFallbackModels chain (default: neither set → readers return null).
    const visionResolverReturning = (
      model: string,
      fallbacks: { global?: string; free?: string } = {}
    ): VisionConfigResolver =>
      ({
        resolveConfig: vi.fn().mockResolvedValue({ config: { model }, source: 'personality' }),
        getGlobalDefaultConfig: vi
          .fn()
          .mockResolvedValue(
            fallbacks.global !== undefined
              ? { model: fallbacks.global, source: 'personality' }
              : null
          ),
        getFreeDefaultVisionConfig: vi
          .fn()
          .mockResolvedValue(
            fallbacks.free !== undefined ? { model: fallbacks.free, source: 'personality' } : null
          ),
      }) as unknown as VisionConfigResolver;

    it('stamps the resolved text model + vision model onto BOTH the LLM job and the image-description child', async () => {
      await createJobChain({
        requestId: 'req-stamp',
        personality: mockPersonality, // seed model 'test-model'
        message: 'What is this?',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        llmConfigResolver: llmResolverReturning('z-ai/glm-5.2', 'user-default'),
        visionConfigResolver: visionResolverReturning('google/gemma-4-31b-it'),
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];

      // Conversation (parent) job carries the user-cascaded model + diagnostic source
      expect(flowCall.data.personality.model).toBe('z-ai/glm-5.2');
      expect(flowCall.data.personality.visionModel).toBe('google/gemma-4-31b-it');
      expect(flowCall.data.configSource).toBe('user-default');

      // Non-model personality fields survive the stamp (spread preserves them).
      expect(flowCall.data.personality.systemPrompt).toBe(mockPersonality.systemPrompt);
      expect(flowCall.data.personality.temperature).toBe(mockPersonality.temperature);

      // Image-description child carries the SAME values (shared stamped personality)
      const imageJob = flowCall.children.find((c: any) => c.name === JobType.ImageDescription);
      expect(imageJob.data.personality.model).toBe('z-ai/glm-5.2');
      expect(imageJob.data.personality.visionModel).toBe('google/gemma-4-31b-it');
    });

    it('stamps the vision model from its OWN cascade, independent of the text source', async () => {
      // Text source is 'personality' (no text override) but vision still resolves +
      // stamps from the independent vision cascade — vision is its own config axis.
      await createJobChain({
        requestId: 'req-vision-indep',
        personality: mockPersonality,
        message: 'What is this?',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        llmConfigResolver: llmResolverReturning('test-model', 'personality'),
        visionConfigResolver: visionResolverReturning('vision-global-default'),
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      // Text untouched (source personality), vision stamped from its own resolver.
      expect(flowCall.data.personality.model).toBe('test-model');
      expect(flowCall.data.configSource).toBe('personality');
      expect(flowCall.data.personality.visionModel).toBe('vision-global-default');
    });

    it('does NOT stamp the hardcoded-fallback vision model (bootstrap window)', async () => {
      // source='hardcoded' = the resolver hit the fallbackVisionModel terminal because no
      // vision globals are seeded yet. Stamping it would force selectVisionModel priority-1
      // to the slow fallback; leaving visionModel unstamped lets priority-2 (main-model
      // vision) win downstream — the whole point of the guard.
      const visionConfigResolver = {
        resolveConfig: vi.fn().mockResolvedValue({
          config: { model: 'qwen/qwen3.5-397b-a17b', source: 'hardcoded' },
          source: 'hardcoded',
        }),
        getGlobalDefaultConfig: vi.fn().mockResolvedValue(null),
        getFreeDefaultVisionConfig: vi.fn().mockResolvedValue(null),
      } as unknown as VisionConfigResolver;

      await createJobChain({
        requestId: 'req-vision-hardcoded',
        personality: mockPersonality, // no seed visionModel
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        visionConfigResolver,
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      // The 397B hardcoded fallback is NOT stamped → visionModel stays unset.
      expect(flowCall.data.personality.visionModel).toBeUndefined();
    });

    it('stamps the visionFallbackModels chain from the global + free vision defaults', async () => {
      await createJobChain({
        requestId: 'req-vision-fallbacks',
        personality: mockPersonality,
        message: 'What is this?',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        visionConfigResolver: visionResolverReturning('primary-vision', {
          global: 'global-vision-default',
          free: 'free-vision-default',
        }),
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.personality.visionModel).toBe('primary-vision');
      // The DB-resolved fallback tiers ride along for the worker's runtime retry loop,
      // in global→free order — the worker composes its local native-main + hardcoded tiers.
      expect(flowCall.data.personality.visionFallbackModels).toEqual([
        'global-vision-default',
        'free-vision-default',
      ]);
    });

    it('dedupes the fallback chain when the global + free defaults are the same model', async () => {
      await createJobChain({
        requestId: 'req-vision-fallbacks-dedup',
        personality: mockPersonality,
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        visionConfigResolver: visionResolverReturning('primary-vision', {
          global: 'same-model',
          free: 'same-model',
        }),
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.personality.visionFallbackModels).toEqual(['same-model']);
    });

    it('omits visionFallbackModels entirely when no DB vision defaults are set', async () => {
      await createJobChain({
        requestId: 'req-vision-no-defaults',
        personality: mockPersonality,
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        visionConfigResolver: visionResolverReturning('primary-vision'), // no global/free
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      // Absent, not an empty array — the worker still has its local T2/T5 tiers.
      expect(flowCall.data.personality.visionFallbackModels).toBeUndefined();
    });

    it('does NOT overwrite provider (AuthStep auto-promote relies on the configured provider)', async () => {
      await createJobChain({
        requestId: 'req-provider',
        personality: mockPersonality, // provider: 'openrouter'
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        llmConfigResolver: llmResolverReturning('z-ai/glm-5.2', 'user-default'),
        visionConfigResolver: visionResolverReturning('google/gemma-4-31b-it'),
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.personality.provider).toBe('openrouter');
    });

    it('keeps the seed visionModel when no vision resolver is wired', async () => {
      const personalityWithVision: LoadedPersonality = {
        ...mockPersonality,
        visionModel: 'seed-vision',
      };

      await createJobChain({
        requestId: 'req-keep-vision',
        personality: personalityWithVision,
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        llmConfigResolver: llmResolverReturning('z-ai/glm-5.2', 'user-default'),
        // visionConfigResolver omitted → visionModel stays at the seed
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.personality.model).toBe('z-ai/glm-5.2');
      expect(flowCall.data.personality.visionModel).toBe('seed-vision');
    });

    it('leaves the seed personality and reports configSource=personality when text source is personality', async () => {
      await createJobChain({
        requestId: 'req-seed',
        personality: mockPersonality,
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        llmConfigResolver: llmResolverReturning('test-model', 'personality'),
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.personality.model).toBe('test-model');
      expect(flowCall.data.configSource).toBe('personality');
    });

    it('falls back to the seed personality when no resolver is wired (back-compat)', async () => {
      await createJobChain({
        requestId: 'req-no-resolver',
        personality: mockPersonality,
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        // both resolvers omitted
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.personality.model).toBe('test-model');
      expect(flowCall.data.configSource).toBe('personality');
    });

    it('falls back to the seed text model when the LLM resolver throws (never blocks job creation)', async () => {
      const llmConfigResolver = {
        resolveConfig: vi.fn().mockRejectedValue(new Error('db down')),
      } as unknown as LlmConfigResolver;

      const jobId = await createJobChain({
        requestId: 'req-throw',
        personality: mockPersonality,
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        llmConfigResolver,
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.personality.model).toBe('test-model');
      expect(flowCall.data.configSource).toBe('personality');
      expect(jobId).toBe('llm-job-123');
    });

    it('leaves the vision model on the seed when the vision resolver throws (fail-open)', async () => {
      const personalityWithVision: LoadedPersonality = {
        ...mockPersonality,
        visionModel: 'seed-vision',
      };
      // resolveConfig is the sole thrower — the readers succeed so the test exercises
      // the resolveConfig-throws path specifically (not an incidental missing-method throw).
      const visionConfigResolver = {
        resolveConfig: vi.fn().mockRejectedValue(new Error('db down')),
        getGlobalDefaultConfig: vi.fn().mockResolvedValue(null),
        getFreeDefaultVisionConfig: vi.fn().mockResolvedValue(null),
      } as unknown as VisionConfigResolver;

      const jobId = await createJobChain({
        requestId: 'req-vision-throw',
        personality: personalityWithVision,
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        visionConfigResolver,
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.personality.visionModel).toBe('seed-vision');
      expect(jobId).toBe('llm-job-123');
    });

    it('stamps the resolved text + vision models onto referenced-message image jobs', async () => {
      const context: JobContext = {
        kind: 'envelope',
        rawAssemblyInputs: { rawMessageContent: 'hello' },
        userId: 'user-123',
        channelId: 'channel-123',
        referencedMessages: [
          {
            referenceNumber: 1,
            discordMessageId: 'discord-msg-1',
            discordUserId: 'discord-user-1',
            authorDisplayName: 'Ref User',
            authorUsername: 'refuser',
            timestamp: '2025-11-30T00:00:00Z',
            locationContext: 'Test Guild > #general',
            content: 'Look at this',
            embeds: '',
            attachments: [
              {
                url: 'https://example.com/ref-image.png',
                name: 'ref-image.png',
                contentType: CONTENT_TYPES.IMAGE_PNG,
                size: 2048,
              },
            ],
          },
        ],
      };

      await createJobChain({
        requestId: 'req-ref-stamp',
        personality: mockPersonality,
        message: 'What is in this image?',
        context,
        responseDestination: mockResponseDestination,
        llmConfigResolver: llmResolverReturning('z-ai/glm-5.2', 'user-default'),
        visionConfigResolver: visionResolverReturning('google/gemma-4-31b-it'),
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      const imageJob = flowCall.children.find((c: any) => c.name === JobType.ImageDescription);
      expect(imageJob.data.personality.model).toBe('z-ai/glm-5.2');
      expect(imageJob.data.personality.visionModel).toBe('google/gemma-4-31b-it');
    });

    it('leaves the seed untouched on an unexpected TTS-tier source (free-default)', async () => {
      // LlmConfigResolver should never return TTS-only tiers; stampResolvedConfig
      // defends against it by leaving the seed personality AND reporting source
      // 'personality' — no "diagnostic lie" where a stamped model contradicts the
      // reported source. The warn log (not asserted here) keeps the violation visible.
      await createJobChain({
        requestId: 'req-free-default',
        personality: mockPersonality,
        message: 'hi',
        context: imageAttachmentContext(),
        responseDestination: mockResponseDestination,
        llmConfigResolver: llmResolverReturning('z-ai/glm-5.2', 'free-default'),
      });

      const flowCall = (flowProducer.add as any).mock.calls[0][0];
      expect(flowCall.data.configSource).toBe('personality');
      // Seed preserved — the unexpected-tier model is NOT stamped.
      expect(flowCall.data.personality.model).toBe('test-model');
    });
  });
});
