/**
 * Component test: the voice-reference version route against real PGLite. The
 * version is computed by SQL, so only a real database can show that it agrees
 * with `computeVoiceVersion` over the stored bytes.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { StatusCodes } from 'http-status-codes';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  generateUserUuid,
  generatePersonalityUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { computeVoiceVersion } from '@tzurot/common-types/utils/ttsVoiceKey';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import {
  createTestPGlite,
  setupTestEnvironment,
  loadPGliteSchema,
  seedUserWithPersona,
  type TestEnvironment,
} from '@tzurot/test-utils';
import { createVoiceReferenceRouter } from './voiceReferences.js';

describe('voice reference version route (real PGLite)', () => {
  let testEnv: TestEnvironment;
  let pglite: PGlite;
  let prisma: PrismaClient;
  let app: express.Express;

  const USER_DISCORD = '55555555555555555555';
  const userId = generateUserUuid(USER_DISCORD);
  const SLUG = 'voiced-character';
  const sampleA = new Uint8Array([0, 1, 2, 3, 255]);
  const sampleB = new Uint8Array([9, 8, 7]);

  beforeAll(async () => {
    testEnv = await setupTestEnvironment();
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    const adapter = new PrismaPGlite(pglite);
    prisma = new PrismaClient({ adapter }) as PrismaClient;
    app = express();
    app.use('/voice-references', createVoiceReferenceRouter(prisma));
  }, 30000);

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    await prisma.personality.deleteMany({});
    await prisma.user.deleteMany({});
    await seedUserWithPersona(prisma, {
      userId,
      personaId: generatePersonalityUuid('voice-version-persona'),
      discordId: USER_DISCORD,
      username: 'voice-version-user',
    });
    await prisma.personality.create({
      data: {
        id: generatePersonalityUuid(SLUG),
        name: 'Voiced Character',
        slug: SLUG,
        characterInfo: 'info',
        personalityTraits: 'traits',
        ownerId: userId,
        voiceReferenceData: sampleA,
        voiceReferenceType: 'audio/wav',
      },
    });
  });

  const getVersion = (slug: string): request.Test =>
    request(app).get(`/voice-references/${slug}/version`);

  it('returns the version of the stored bytes, and a new one once the sample changes', async () => {
    const before = await getVersion(SLUG);

    expect(before.status).toBe(StatusCodes.OK);
    expect(before.body).toEqual({ version: computeVoiceVersion(sampleA) });
    expect(before.headers['cache-control']).toBe('no-store');

    await prisma.personality.update({
      where: { slug: SLUG },
      data: { voiceReferenceData: sampleB },
    });
    const after = await getVersion(SLUG);

    expect(after.body).toEqual({ version: computeVoiceVersion(sampleB) });
    expect(computeVoiceVersion(sampleB)).not.toBe(computeVoiceVersion(sampleA));
  });

  it('versions the same bytes that the sample route serves', async () => {
    const audio = await request(app)
      .get(`/voice-references/${SLUG}`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
    const version = await getVersion(SLUG);

    expect(audio.status).toBe(StatusCodes.OK);
    expect(version.body).toEqual({ version: computeVoiceVersion(audio.body as Buffer) });
  });

  it('is 404 once the sample is removed', async () => {
    await prisma.personality.update({
      where: { slug: SLUG },
      data: { voiceReferenceData: null, voiceReferenceType: null },
    });

    const response = await getVersion(SLUG);

    expect(response.status).toBe(StatusCodes.NOT_FOUND);
  });

  it('is 404 for an unknown slug', async () => {
    const response = await getVersion('nobody');

    expect(response.status).toBe(StatusCodes.NOT_FOUND);
  });
});
