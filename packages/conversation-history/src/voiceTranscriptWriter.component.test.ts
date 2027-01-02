/**
 * PGLite component tests for `updateStoredVoiceTranscripts` and
 * `writeTriggerVoiceTranscriptionMetadata`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { countTextTokens } from '@tzurot/common-types/utils/tokenCounter';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { ConversationHistoryService } from './ConversationHistoryService.js';
import {
  updateStoredVoiceTranscripts,
  writeTriggerVoiceTranscriptionMetadata,
} from './voiceTranscriptWriter.js';

const OWNER_ID = '8a1b0f66-1111-4000-8000-000000000001';
const PERSONA_ID = '8a1b0f66-1111-4000-8000-000000000002';
const PERSONALITY_A = '8a1b0f66-1111-4000-8000-000000000003';
const PERSONALITY_B = '8a1b0f66-1111-4000-8000-000000000004';
const DIGEST_A = '8a1b0f66-1111-4000-8000-000000000021';
const DIGEST_B = '8a1b0f66-1111-4000-8000-000000000022';
const CHANNEL_ID = '950000000000000001';

const BASE_MS = Date.now() - 60 * 60_000;
const at = (seconds: number): Date => new Date(BASE_MS + seconds * 1000);
const idAt = (seconds: number): string => String(msToSnowflake(BASE_MS + seconds * 1000));

describe('voiceTranscriptWriter (PGLite component)', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;
  let history: ConversationHistoryService;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) });
    await seedUserWithPersona(prisma, {
      userId: OWNER_ID,
      personaId: PERSONA_ID,
      discordId: '240000000000000042',
    });
    await prisma.$executeRaw`
      INSERT INTO personalities
        (id, name, slug, character_info, personality_traits, owner_id, updated_at)
      VALUES
        (${PERSONALITY_A}::uuid, 'VoiceCharA', 'voice-char-a', 'info', 'traits', ${OWNER_ID}::uuid, NOW()),
        (${PERSONALITY_B}::uuid, 'VoiceCharB', 'voice-char-b', 'info', 'traits', ${OWNER_ID}::uuid, NOW())
    `;
    history = new ConversationHistoryService(prisma);
  }, 30000);

  beforeEach(async () => {
    await prisma.personaPersonalityDigest.deleteMany();
    await prisma.conversationHistory.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  it('overwrites wrapped transcript in place, preserves sibling metadata, recomputes tokenCount, bumps updated_at, and clears digests', async () => {
    const msgId = idAt(10);
    const originalContent =
      'Voice note caption\n\n[Voice message: 6.4s]\n<voice_transcripts><transcript>stale draft</transcript></voice_transcripts>';
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: originalContent,
      discordMessageId: [msgId],
      timestamp: at(10),
      messageMetadata: {
        incognito: false,
        turnMode: { usesPast: true, leavesTrace: true, knowsYou: true },
        forwardedFrom: { authorName: 'Alice' },
        referencedMessages: [
          {
            discordMessageId: idAt(5),
            authorUsername: 'bob',
            authorDisplayName: 'Bob',
            content: 'prior',
            timestamp: at(5).toISOString(),
            locationContext: '#general',
          },
        ],
      },
    });
    const before = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: msgId } },
    });
    // Backdate updated_at so NOW() is guaranteed strictly greater.
    await prisma.$executeRaw`
      UPDATE conversation_history
      SET updated_at = NOW() - INTERVAL '1 hour'
      WHERE id = ${before.id}::uuid
    `;
    const backdated = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: before.id },
    });

    await prisma.personaPersonalityDigest.create({
      data: {
        id: DIGEST_A,
        personaId: PERSONA_ID,
        personalityId: PERSONALITY_A,
        digestText: 'stale recap',
        digestStatus: 'done',
        sourceRowIds: [before.id],
      },
    });

    const stt = {
      engine: 'parakeet-cpp',
      version: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
      transcribedAt: '2027-01-02T04:10:00.000Z',
    };
    const result = await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: msgId,
      channelId: CHANNEL_ID,
      transcript: 'updated crisp transcript with more words than before',
      stt,
    });

    expect(result).toEqual({ updatedCount: 1, updatedRowIds: [before.id] });

    const after = await prisma.conversationHistory.findUniqueOrThrow({
      where: { id: before.id },
    });
    const expectedContent =
      'Voice note caption\n\n[Voice message: 6.4s]\n<voice_transcripts><transcript>updated crisp transcript with more words than before</transcript></voice_transcripts>';
    expect(after.content).toBe(expectedContent);
    expect(after.tokenCount).toBe(countTextTokens(expectedContent));
    expect(after.updatedAt.getTime()).toBeGreaterThan(backdated.updatedAt.getTime());

    const meta = after.messageMetadata as Record<string, unknown>;
    expect(meta.voiceTranscription).toEqual(stt);
    expect(meta.incognito).toBe(false);
    expect(meta.turnMode).toEqual({ usesPast: true, leavesTrace: true, knowsYou: true });
    expect(meta.forwardedFrom).toEqual({ authorName: 'Alice' });
    expect(meta.referencedMessages).toHaveLength(1);
    expect(meta.voiceTranscripts).toBeUndefined();

    const digest = await prisma.personaPersonalityDigest.findUniqueOrThrow({
      where: { id: DIGEST_A },
    });
    expect(digest.digestText).toBeNull();
  });

  it('fans out updates across multiple personalities sharing discordMessageId', async () => {
    const msgId = idAt(20);
    for (const personalityId of [PERSONALITY_A, PERSONALITY_B]) {
      await history.addMessage({
        channelId: CHANNEL_ID,
        guildId: null,
        personalityId,
        personaId: PERSONA_ID,
        role: MessageRole.User,
        content:
          '[Voice message: 3.0s]\n<voice_transcripts><transcript>old text</transcript></voice_transcripts>',
        discordMessageId: [msgId],
        timestamp: at(20),
      });
    }
    const rowA = await prisma.conversationHistory.findFirstOrThrow({
      where: { personalityId: PERSONALITY_A },
    });
    const rowB = await prisma.conversationHistory.findFirstOrThrow({
      where: { personalityId: PERSONALITY_B },
    });
    await prisma.personaPersonalityDigest.createMany({
      data: [
        {
          id: DIGEST_A,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_A,
          digestText: 'recap a',
          digestStatus: 'done',
          sourceRowIds: [rowA.id],
        },
        {
          id: DIGEST_B,
          personaId: PERSONA_ID,
          personalityId: PERSONALITY_B,
          digestText: 'recap b',
          digestStatus: 'done',
          sourceRowIds: [rowB.id],
        },
      ],
    });

    const result = await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: msgId,
      channelId: CHANNEL_ID,
      transcript: 'new fanout text',
      stt: {
        engine: 'nemo',
        version: 'nvidia/parakeet-tdt-0.6b-v3',
        transcribedAt: '2027-01-02T04:15:00.000Z',
      },
    });

    expect(result.updatedCount).toBe(2);
    expect(new Set(result.updatedRowIds)).toEqual(new Set([rowA.id, rowB.id]));
    for (const id of [rowA.id, rowB.id]) {
      const updated = await prisma.conversationHistory.findUniqueOrThrow({ where: { id } });
      expect(updated.content).toBe(
        '[Voice message: 3.0s]\n<voice_transcripts><transcript>new fanout text</transcript></voice_transcripts>'
      );
    }
    expect(
      (await prisma.personaPersonalityDigest.findUniqueOrThrow({ where: { id: DIGEST_A } }))
        .digestText
    ).toBeNull();
    expect(
      (await prisma.personaPersonalityDigest.findUniqueOrThrow({ where: { id: DIGEST_B } }))
        .digestText
    ).toBeNull();
  });

  it('updates bare transcript rows and upgrades failed-header rows cleanly', async () => {
    const bareId = idAt(30);
    const failedId = idAt(31);
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'bare old transcript',
      discordMessageId: [bareId],
      timestamp: at(30),
    });
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: '[Voice message: 5.2s]\nAudio transcription failed (timeout)',
      discordMessageId: [failedId],
      timestamp: at(31),
    });

    await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: bareId,
      transcript: 'bare new transcript',
    });
    await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: failedId,
      transcript: 'recovered audio words',
    });

    const bareRow = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: bareId } },
    });
    const failedRow = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: failedId } },
    });
    expect(bareRow.content).toBe('bare new transcript');
    expect(failedRow.content).toBe(
      '[Voice message: 5.2s]\n<voice_transcripts><transcript>recovered audio words</transcript></voice_transcripts>'
    );
  });

  it('never inserts a row when discordMessageId does not match any stored row', async () => {
    const result = await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: idAt(99),
      channelId: CHANNEL_ID,
      transcript: 'orphan transcript',
    });

    expect(result).toEqual({ updatedCount: 0, updatedRowIds: [] });
    expect(await prisma.conversationHistory.count()).toBe(0);
  });

  it('preserves existing content and metadata when given empty or whitespace transcript', async () => {
    const msgId = idAt(40);
    const originalMeta = {
      engine: 'mistral',
      version: 'voxtral-mini-latest',
      transcribedAt: '2027-01-02T04:00:00.000Z',
    };
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'good existing transcript',
      discordMessageId: [msgId],
      timestamp: at(40),
      messageMetadata: { voiceTranscription: originalMeta },
    });

    const emptyResult = await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: msgId,
      transcript: '   \n\t ',
      stt: {
        engine: 'nemo',
        version: 'nvidia/parakeet-tdt-0.6b-v3',
        transcribedAt: '2027-01-02T04:20:00.000Z',
      },
    });

    expect(emptyResult).toEqual({ updatedCount: 0, updatedRowIds: [] });
    const row = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: msgId } },
    });
    expect(row.content).toBe('good existing transcript');
    expect((row.messageMetadata as Record<string, unknown>).voiceTranscription).toEqual(
      originalMeta
    );
  });

  it('ignores assistant rows and soft-deleted user rows', async () => {
    const deletedId = idAt(50);
    const assistantId = idAt(51);

    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'deleted user voice',
      discordMessageId: [deletedId],
      timestamp: at(50),
    });
    const deletedRow = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: deletedId } },
    });
    await prisma.conversationHistory.update({
      where: { id: deletedRow.id },
      data: { deletedAt: new Date() },
    });

    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.Assistant,
      content: 'assistant reply',
      discordMessageId: [assistantId],
      timestamp: at(51),
    });

    expect(
      await updateStoredVoiceTranscripts(prisma, {
        discordMessageId: deletedId,
        transcript: 'should not land',
      })
    ).toEqual({ updatedCount: 0, updatedRowIds: [] });

    expect(
      await updateStoredVoiceTranscripts(prisma, {
        discordMessageId: assistantId,
        transcript: 'should not land',
      })
    ).toEqual({ updatedCount: 0, updatedRowIds: [] });

    expect(
      (await prisma.conversationHistory.findUniqueOrThrow({ where: { id: deletedRow.id } })).content
    ).toBe('deleted user voice');
    expect(
      (
        await prisma.conversationHistory.findFirstOrThrow({
          where: { discordMessageId: { has: assistantId } },
        })
      ).content
    ).toBe('assistant reply');
  });

  it('applies newest-wins with no engine ranking (parakeet-cpp overwrites mistral and mistral overwrites parakeet-cpp)', async () => {
    const msgId = idAt(60);
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: 'initial mistral transcript',
      discordMessageId: [msgId],
      timestamp: at(60),
      messageMetadata: {
        voiceTranscription: {
          engine: 'mistral',
          version: 'voxtral-mini-latest',
          transcribedAt: '2027-01-02T04:00:00.000Z',
        },
      },
    });

    const cppMeta = {
      engine: 'parakeet-cpp',
      version: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
      transcribedAt: '2027-01-02T04:05:00.000Z',
    };
    await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: msgId,
      transcript: 'parakeet-cpp rerun',
      stt: cppMeta,
    });
    let row = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: msgId } },
    });
    expect(row.content).toBe('parakeet-cpp rerun');
    expect((row.messageMetadata as Record<string, unknown>).voiceTranscription).toEqual(cppMeta);

    const mistralMeta = {
      engine: 'mistral',
      version: 'voxtral-mini-latest',
      transcribedAt: '2027-01-02T04:10:00.000Z',
    };
    await updateStoredVoiceTranscripts(prisma, {
      discordMessageId: msgId,
      transcript: 'mistral rerun',
      stt: mistralMeta,
    });
    row = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: msgId } },
    });
    expect(row.content).toBe('mistral rerun');
    expect((row.messageMetadata as Record<string, unknown>).voiceTranscription).toEqual(
      mistralMeta
    );
  });

  it('writeTriggerVoiceTranscriptionMetadata merges voiceTranscription while preserving sibling metadata keys', async () => {
    const msgId = idAt(70);
    await history.addMessage({
      channelId: CHANNEL_ID,
      guildId: null,
      personalityId: PERSONALITY_A,
      personaId: PERSONA_ID,
      role: MessageRole.User,
      content: '[Voice message: 4.0s]',
      discordMessageId: [msgId],
      timestamp: at(70),
      messageMetadata: {
        isForwarded: true,
        turnMode: { usesPast: true, leavesTrace: false, knowsYou: true },
      },
    });

    const stt = {
      engine: 'elevenlabs',
      version: 'scribe_v1',
      transcribedAt: '2027-01-02T04:25:00.000Z',
    };
    const updated = await writeTriggerVoiceTranscriptionMetadata(
      prisma,
      { channelId: CHANNEL_ID, personalityId: PERSONALITY_A, personaId: PERSONA_ID },
      msgId,
      stt
    );

    expect(updated).toBe(true);
    const row = await prisma.conversationHistory.findFirstOrThrow({
      where: { discordMessageId: { has: msgId } },
    });
    const meta = row.messageMetadata as Record<string, unknown>;
    expect(meta.voiceTranscription).toEqual(stt);
    expect(meta.isForwarded).toBe(true);
    expect(meta.turnMode).toEqual({ usesPast: true, leavesTrace: false, knowsYou: true });
  });
});
