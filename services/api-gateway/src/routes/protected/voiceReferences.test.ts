/**
 * Voice Reference Route Tests
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { StatusCodes } from 'http-status-codes';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({ INTERNAL_SERVICE_SECRET: 'test-secret' }),
  };
});

vi.mock('@tzurot/common-types/constants/media', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/constants/media')>(
    '@tzurot/common-types/constants/media'
  );
  return {
    ...actual,
    VOICE_REFERENCE_LIMITS: {
      ALLOWED_TYPES: [
        'audio/wav',
        'audio/mpeg',
        'audio/ogg',
        'audio/flac',
        'audio/x-wav',
        'audio/wave',
      ],
    },
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

vi.mock('../../utils/errorResponses.js', async () => {
  const actual = await vi.importActual<typeof import('../../utils/errorResponses.js')>(
    '../../utils/errorResponses.js'
  );
  return {
    ...actual,
    ErrorResponses: {
      ...actual.ErrorResponses,
      validationError: vi.fn((message: string) => ({ error: 'Validation Error', message })),
      notFound: vi.fn((resource: string) => ({
        error: 'Not Found',
        message: `${resource} not found`,
      })),
      internalError: vi.fn((message: string) => ({ error: 'Internal Error', message })),
      unauthorized: vi.fn((message: string) => ({ error: 'UNAUTHORIZED', message })),
    },
  };
});

vi.mock('../../utils/validators.js', () => ({
  validateSlug: vi.fn((slug: string | undefined) => {
    if (!slug || slug.length > 64 || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      return { valid: false, error: { error: 'Validation Error', message: 'Invalid slug' } };
    }
    return { valid: true };
  }),
}));

import { createVoiceReferenceRouter } from './voiceReferences.js';
import { requireServiceAuth } from '../../services/AuthMiddleware.js';

function createMockPrisma() {
  return {
    personality: {
      findUnique: vi.fn(),
    },
    $queryRaw: vi.fn(),
  };
}

describe('Voice Reference Routes', () => {
  let app: express.Express;
  let mockPrisma: ReturnType<typeof createMockPrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma = createMockPrisma();
    app = express();
    app.use('/voice-references', createVoiceReferenceRouter(mockPrisma as never));
  });

  describe('GET /:slug', () => {
    it('should reject slug with special characters', async () => {
      const response = await request(app).get('/voice-references/test<script>');

      expect(response.status).toBe(StatusCodes.BAD_REQUEST);
      expect(response.body.error).toBe('Validation Error');
    });

    it('should reject slug with uppercase letters', async () => {
      const response = await request(app).get('/voice-references/TestBot');

      expect(response.status).toBe(StatusCodes.BAD_REQUEST);
      expect(response.body.error).toBe('Validation Error');
    });

    it('should reject slug with underscores', async () => {
      const response = await request(app).get('/voice-references/test_bot');

      expect(response.status).toBe(StatusCodes.BAD_REQUEST);
      expect(response.body.error).toBe('Validation Error');
    });

    it('should return 404 when personality has no voice reference', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        voiceReferenceData: null,
        voiceReferenceType: null,
      });

      const response = await request(app).get('/voice-references/testbot');

      expect(response.status).toBe(StatusCodes.NOT_FOUND);
      expect(response.body.error).toBe('Not Found');
    });

    it('should return 404 when personality does not exist', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const response = await request(app).get('/voice-references/nonexistent');

      expect(response.status).toBe(StatusCodes.NOT_FOUND);
    });

    it('should serve voice reference with correct content type and length', async () => {
      const audioBuffer = Buffer.from('fake-wav-data');
      mockPrisma.personality.findUnique.mockResolvedValue({
        voiceReferenceData: audioBuffer,
        voiceReferenceType: 'audio/wav',
      });

      const response = await request(app).get('/voice-references/testbot');

      expect(response.status).toBe(StatusCodes.OK);
      expect(response.headers['content-type']).toContain('audio/wav');
      expect(response.headers['content-length']).toBe(String(audioBuffer.length));
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual(audioBuffer);
    });

    it('should default to audio/wav when voiceReferenceType is null', async () => {
      const audioBuffer = Buffer.from('fake-audio');
      mockPrisma.personality.findUnique.mockResolvedValue({
        voiceReferenceData: audioBuffer,
        voiceReferenceType: null,
      });

      const response = await request(app).get('/voice-references/testbot');

      expect(response.status).toBe(StatusCodes.OK);
      expect(response.headers['content-type']).toContain('audio/wav');
    });

    it('should fall back to audio/wav for unexpected stored MIME type and warn', async () => {
      const audioBuffer = Buffer.from('fake-audio');
      mockPrisma.personality.findUnique.mockResolvedValue({
        voiceReferenceData: audioBuffer,
        voiceReferenceType: 'text/html',
      });

      const response = await request(app).get('/voice-references/testbot');

      expect(response.status).toBe(StatusCodes.OK);
      expect(response.headers['content-type']).toContain('audio/wav');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { slug: 'testbot', storedType: 'text/html' },
        'Invalid stored MIME type, falling back to audio/wav'
      );
    });

    it('should handle database error gracefully', async () => {
      mockPrisma.personality.findUnique.mockRejectedValue(new Error('DB down'));

      const response = await request(app).get('/voice-references/testbot');

      expect(response.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.error).toBe('Internal Error');
    });

    it('should query with correct select fields', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      await request(app).get('/voice-references/my-persona');

      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { slug: 'my-persona' },
        select: { voiceReferenceData: true, voiceReferenceType: true },
      });
    });
  });

  describe('GET /:slug/version', () => {
    it('returns the version the query produced, uncached', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ version: '0123abcd' }]);

      const response = await request(app).get('/voice-references/testbot/version');

      expect(response.status).toBe(StatusCodes.OK);
      expect(response.body).toEqual({ version: '0123abcd' });
      expect(response.headers['cache-control']).toBe('no-store');
      // Tagged template: the values arrive after the strings array.
      expect(mockPrisma.$queryRaw.mock.calls[0].slice(1)).toEqual([8, 'testbot']);
    });

    it.each([
      ['there is no such personality', []],
      ['the personality has no sample', [{ version: null }]],
    ])('is 404 when %s', async (_label, rows) => {
      mockPrisma.$queryRaw.mockResolvedValue(rows);

      const response = await request(app).get('/voice-references/testbot/version');

      expect(response.status).toBe(StatusCodes.NOT_FOUND);
      expect(response.body.message).toBe('Voice reference not found');
    });

    it('is 400 for an invalid slug, without querying', async () => {
      const response = await request(app).get('/voice-references/TestBot/version');

      expect(response.status).toBe(StatusCodes.BAD_REQUEST);
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('is 500 when the query fails', async () => {
      mockPrisma.$queryRaw.mockRejectedValue(new Error('DB down'));

      const response = await request(app).get('/voice-references/testbot/version');

      expect(response.status).toBe(StatusCodes.INTERNAL_SERVER_ERROR);
      expect(response.body.error).toBe('Internal Error');
    });
  });

  describe('with requireServiceAuth mounted upstream', () => {
    // Verifies the middleware-plus-router composition produces correct
    // access control: unauthenticated requests → 401, matching secret → 200.
    // Documents that /voice-references requires service auth; production
    // wiring is the umbrella `app.use(requireServiceAuth())` in index.ts.

    function buildProtectedApp(): express.Express {
      const protectedApp = express();
      protectedApp.use(requireServiceAuth());
      protectedApp.use('/voice-references', createVoiceReferenceRouter(mockPrisma as never));
      return protectedApp;
    }

    // Missing/invalid service credentials are an authentication failure:
    // `ErrorCode.UNAUTHORIZED` → HTTP 401 per RFC 7235. Matches the
    // metrics-route test's expectation for the same reason.
    it('should reject requests without the X-Service-Auth header', async () => {
      const response = await request(buildProtectedApp()).get('/voice-references/testbot');

      expect(response.status).toBe(StatusCodes.UNAUTHORIZED);
    });

    it('should reject requests with the wrong X-Service-Auth secret', async () => {
      const response = await request(buildProtectedApp())
        .get('/voice-references/testbot')
        .set('X-Service-Auth', 'wrong-secret');

      expect(response.status).toBe(StatusCodes.UNAUTHORIZED);
    });

    it('should allow requests with the correct X-Service-Auth secret', async () => {
      const audioBuffer = Buffer.from('fake-wav-data');
      mockPrisma.personality.findUnique.mockResolvedValue({
        voiceReferenceData: audioBuffer,
        voiceReferenceType: 'audio/wav',
      });

      const response = await request(buildProtectedApp())
        .get('/voice-references/testbot')
        .set('X-Service-Auth', 'test-secret');

      expect(response.status).toBe(StatusCodes.OK);
      expect(response.headers['content-type']).toContain('audio/wav');
    });
  });
});
