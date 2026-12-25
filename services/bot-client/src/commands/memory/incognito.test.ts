/**
 * Tests for Memory Incognito Mode Handlers
 *
 * `enable`, `disable`, and `status` are repointed to `/memory mode` (`setSessionMode`
 * / `getSessionModes`) with approved copy and the pointer line. `forget` is unchanged.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  handleIncognitoEnable,
  handleIncognitoDisable,
  handleIncognitoStatus,
  handleIncognitoForget,
} from './incognito.js';
import { OLD_COMMAND_POINTER } from './modeText.js';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';
import { GatewayApiError } from '@tzurot/clients';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

const clientsForMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: clientsForMock,
}));

const mockCreateSuccessEmbed = vi.fn(() => ({ type: 'success' }));
const mockCreateInfoEmbed = vi.fn(() => ({ type: 'info' }));
vi.mock('../../utils/commandHelpers.js', () => ({
  createSuccessEmbed: (...args: unknown[]) =>
    mockCreateSuccessEmbed(...(args as Parameters<typeof mockCreateSuccessEmbed>)),
  createInfoEmbed: (...args: unknown[]) =>
    mockCreateInfoEmbed(...(args as Parameters<typeof mockCreateInfoEmbed>)),
}));

const mockResolvePersonalityId = vi.fn();
const mockGetPersonalityName = vi.fn();
vi.mock('./autocomplete.js', () => ({
  resolvePersonalityId: (...args: unknown[]) => mockResolvePersonalityId(...args),
  getPersonalityName: (...args: unknown[]) => mockGetPersonalityName(...args),
}));

interface MemoryClientStub {
  getSessionModes: ReturnType<typeof vi.fn>;
  setSessionMode: ReturnType<typeof vi.fn>;
  incognitoForget: ReturnType<typeof vi.fn>;
}

const EXPIRES_ISO = '2026-12-25T00:00:00.000Z';
const EXPIRES_TS = `<t:${Math.floor(Date.parse(EXPIRES_ISO) / 1000)}:R>`;

function createStub(): MemoryClientStub {
  return {
    getSessionModes: vi.fn(),
    setSessionMode: vi.fn(),
    incognitoForget: vi.fn(),
  };
}

describe('Memory Incognito Handlers', () => {
  const mockEditReply = vi.fn();
  let stub: MemoryClientStub;

  beforeEach(() => {
    vi.clearAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
  });

  function createMockContext(options: {
    character?: string | null;
    duration?: string;
    timeframe?: string;
  }) {
    return {
      user: { id: '123456789', username: 'testuser' },
      interaction: {
        user: { id: '123456789', username: 'testuser' },
        options: {
          getString: (name: string) => {
            if (name === 'character')
              return options.character === undefined ? 'lilith' : options.character;
            if (name === 'timeframe') return options.duration ?? options.timeframe ?? '1h';
            return null;
          },
        },
      },
      editReply: mockEditReply,
    } as unknown as Parameters<typeof handleIncognitoEnable>[0];
  }

  describe('handleIncognitoEnable', () => {
    it('calls setSessionMode with incognito and appends the changed-behavior note + pointer', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'personality-uuid-123',
          personalityName: 'Lilith',
          previousMode: 'fresh',
          entry: {
            personalityId: 'personality-uuid-123',
            mode: 'incognito',
            expiresAt: EXPIRES_ISO,
            nextMode: 'normal',
          },
          effectiveMode: 'incognito',
        })
      );

      await handleIncognitoEnable(createMockContext({ character: 'lilith', duration: '1h' }));

      expect(stub.setSessionMode).toHaveBeenCalledWith({
        personalityId: 'personality-uuid-123',
        mode: 'incognito',
        duration: '1h',
      });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(`👻 **Incognito is on for Lilith** · ends ${EXPIRES_TS}`);
      expect(reply).toContain(
        '**Incognito changed:** it now also starts from a blank slate. To let Lilith keep using what it remembers, choose Off the record.'
      );
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('enables incognito mode for all personalities without calling resolvePersonalityId', async () => {
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'all',
          personalityName: null,
          previousMode: 'normal',
          entry: {
            personalityId: 'all',
            mode: 'incognito',
            expiresAt: null,
            nextMode: null,
          },
          effectiveMode: 'incognito',
        })
      );

      await handleIncognitoEnable(createMockContext({ character: 'all', duration: 'forever' }));

      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.setSessionMode).toHaveBeenCalledWith({
        personalityId: 'all',
        mode: 'incognito',
        duration: 'forever',
      });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(
        '👻 **Incognito is on for all characters** · ends when you turn it off'
      );
      expect(reply).toContain('To let all characters keep using what it remembers');
    });

    it('should handle personality not found', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'not-found' });

      await handleIncognitoEnable(createMockContext({ character: 'unknown' }));

      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('unknown'),
      });
      expect(stub.setSessionMode).not.toHaveBeenCalled();
    });

    it('shows "try again" (unavailable), not "not found", on an infra failure', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'unavailable' });

      await handleIncognitoEnable(createMockContext({ character: 'lilith' }));

      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Autocomplete was unavailable'),
      });
      expect(stub.setSessionMode).not.toHaveBeenCalled();
    });

    it('should handle API error without claiming mode is on', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.setSessionMode.mockResolvedValue(makeErr(500, 'Server error'));

      await handleIncognitoEnable(createMockContext({ character: 'lilith' }));

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('Server error');
      expect(reply).not.toContain('Incognito is on');
    });

    it('a WRITE timeout renders the uncertain-write shape, never "try again"', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'p1' });
      stub.setSessionMode.mockRejectedValue(
        new GatewayApiError('Failed to enable: 0 - timed out', 0, 'timeout')
      );

      await handleIncognitoEnable(createMockContext({ character: 'lilith' }));

      const reply = (mockEditReply.mock.calls.at(-1)?.[0] as { content: string }).content;
      expect(reply).toContain('may still be applying');
      expect(reply).not.toMatch(/try again(?! later)/i);
    });

    it('rejects the autocomplete-error sentinel before calling resolver or gateway', async () => {
      await handleIncognitoEnable(createMockContext({ character: '__autocomplete_error__' }));

      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.setSessionMode).not.toHaveBeenCalled();
      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Autocomplete was unavailable'),
      });
    });

    it('renders the failedAction fallback when the resolver throws', async () => {
      mockResolvePersonalityId.mockRejectedValue(new Error('unexpected boom'));

      await handleIncognitoEnable(createMockContext({ character: 'lilith' }));

      const reply = (mockEditReply.mock.calls.at(-1)?.[0] as { content: string }).content;
      expect(reply).toContain('enable incognito mode');
      expect(reply).not.toContain('Incognito is on');
    });
  });

  describe('handleIncognitoDisable', () => {
    it('calls setSessionMode with normal and renders Normal copy + pointer', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'personality-uuid-123',
          personalityName: 'Lilith',
          previousMode: 'incognito',
          entry: {
            personalityId: 'personality-uuid-123',
            mode: 'normal',
            expiresAt: null,
            nextMode: null,
          },
          effectiveMode: 'normal',
        })
      );

      await handleIncognitoDisable(createMockContext({ character: 'lilith' }));

      expect(stub.setSessionMode).toHaveBeenCalledWith({
        personalityId: 'personality-uuid-123',
        mode: 'normal',
      });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('✅ **Back to normal with Lilith**');
      expect(reply).toContain('What you said while Incognito was on stays out of its memory.');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('fetches global all session when disabling a character while all is stricter', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'personality-uuid-123',
          personalityName: 'Lilith',
          previousMode: 'incognito',
          entry: {
            personalityId: 'personality-uuid-123',
            mode: 'normal',
            expiresAt: null,
            nextMode: null,
          },
          effectiveMode: 'offRecord',
        })
      );
      stub.getSessionModes.mockResolvedValue(
        makeOk({
          sessions: [
            {
              personalityId: 'all',
              mode: 'offRecord',
              expiresAt: null,
              nextMode: null,
            },
          ],
          effectiveMode: 'offRecord',
        })
      );

      await handleIncognitoDisable(createMockContext({ character: 'lilith' }));

      expect(stub.getSessionModes).toHaveBeenCalledWith({ personalityId: 'all' });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(
        'You set Normal for Lilith, but Off the record is on for all characters until you turn it off, so Off the record applies here too.'
      );
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('disables incognito for all personalities', async () => {
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'all',
          personalityName: null,
          previousMode: 'normal',
          entry: {
            personalityId: 'all',
            mode: 'normal',
            expiresAt: null,
            nextMode: null,
          },
          effectiveMode: 'normal',
        })
      );

      await handleIncognitoDisable(createMockContext({ character: 'all' }));

      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.setSessionMode).toHaveBeenCalledWith({
        personalityId: 'all',
        mode: 'normal',
      });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).not.toContain('stays out of its memory');
    });

    it('should handle API error', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      stub.setSessionMode.mockResolvedValue(makeErr(500, 'Server error'));

      await handleIncognitoDisable(createMockContext({ character: 'lilith' }));

      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Server error'),
      });
    });

    it('rejects the autocomplete-error sentinel before calling resolver or gateway', async () => {
      await handleIncognitoDisable(createMockContext({ character: '__autocomplete_error__' }));

      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.setSessionMode).not.toHaveBeenCalled();
    });

    it('stops without calling gateway when character is not found or autocomplete is unavailable', async () => {
      mockResolvePersonalityId.mockResolvedValueOnce({ kind: 'not-found' });
      await handleIncognitoDisable(createMockContext({ character: 'unknown' }));
      expect(mockEditReply).toHaveBeenLastCalledWith({
        content: expect.stringContaining('unknown'),
      });

      mockResolvePersonalityId.mockResolvedValueOnce({ kind: 'unavailable' });
      await handleIncognitoDisable(createMockContext({ character: 'lilith' }));
      expect(mockEditReply).toHaveBeenLastCalledWith({
        content: expect.stringContaining('Autocomplete was unavailable'),
      });
      expect(stub.setSessionMode).not.toHaveBeenCalled();
    });

    it('renders the failedAction fallback when the resolver or gateway throws', async () => {
      mockResolvePersonalityId.mockRejectedValue(new Error('unexpected boom'));

      await handleIncognitoDisable(createMockContext({ character: 'lilith' }));

      const reply = (mockEditReply.mock.calls.at(-1)?.[0] as { content: string }).content;
      expect(reply).toContain('disable incognito mode');
      expect(reply).not.toContain('Back to normal');
    });
  });

  describe('handleIncognitoStatus', () => {
    it('delegates to handleModeStatus and appends the pointer line', async () => {
      stub.getSessionModes.mockResolvedValue(makeOk({ sessions: [], effectiveMode: null }));

      await handleIncognitoStatus(createMockContext({ character: null }));

      expect(stub.getSessionModes).toHaveBeenCalledWith({});
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('No mode is on. Characters remember you and your chats as usual.');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('passes the resolved character as a status filter', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.getSessionModes.mockResolvedValue(makeOk({ sessions: [], effectiveMode: 'normal' }));

      await handleIncognitoStatus(createMockContext({ character: 'lilith' }));

      expect(stub.getSessionModes).toHaveBeenCalledWith({
        personalityId: 'personality-uuid-123',
      });
    });
  });

  describe('handleIncognitoForget', () => {
    it('should delete recent memories successfully', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.incognitoForget.mockResolvedValue(
        makeOk({
          deletedCount: 5,
          personalities: ['Lilith'],
          message: 'Deleted 5 memories from the last 15m',
        })
      );

      await handleIncognitoForget(createMockContext({ character: 'lilith', timeframe: '15m' }));

      expect(stub.incognitoForget).toHaveBeenCalledWith({
        personalityId: 'personality-uuid-123',
        timeframe: '15m',
      });
      expect(mockCreateSuccessEmbed).toHaveBeenCalledWith(
        '🗑️ Memories Deleted',
        expect.stringContaining('5 memories')
      );
    });

    it('should delete memories for all personalities', async () => {
      stub.incognitoForget.mockResolvedValue(
        makeOk({
          deletedCount: 12,
          personalities: ['Lilith', 'Sarcastic', 'Sage'],
          message: 'Deleted 12 memories from the last 1h',
        })
      );

      await handleIncognitoForget(createMockContext({ character: 'all', timeframe: '1h' }));

      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.incognitoForget).toHaveBeenCalledWith({
        personalityId: 'all',
        timeframe: '1h',
      });
    });

    it('should show info when no memories found', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.incognitoForget.mockResolvedValue(
        makeOk({
          deletedCount: 0,
          personalities: [],
          message: 'No memories found in the last 5m',
        })
      );

      await handleIncognitoForget(createMockContext({ character: 'lilith', timeframe: '5m' }));

      expect(mockCreateInfoEmbed).toHaveBeenCalledWith(
        '🗑️ No Memories Found',
        expect.stringContaining('No unlocked memories')
      );
    });

    it('should handle personality not found', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'not-found' });

      await handleIncognitoForget(createMockContext({ character: 'unknown' }));

      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('unknown'),
      });
      expect(stub.incognitoForget).not.toHaveBeenCalled();
    });

    it('shows "try again" (unavailable), not "not found", on an infra failure', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'unavailable' });

      await handleIncognitoForget(createMockContext({ character: 'lilith', timeframe: '5m' }));

      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Autocomplete was unavailable'),
      });
      expect(stub.incognitoForget).not.toHaveBeenCalled();
    });

    it('should handle API error', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      stub.incognitoForget.mockResolvedValue(makeErr(500, 'Server error'));

      await handleIncognitoForget(createMockContext({ character: 'lilith' }));

      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Server error'),
      });
    });

    it('should handle exceptions', async () => {
      mockResolvePersonalityId.mockRejectedValue(new Error('Network error'));

      await handleIncognitoForget(createMockContext({ character: 'lilith' }));

      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Failed to delete recent memories'),
      });
    });

    it('rejects the autocomplete-error sentinel before calling resolver or gateway', async () => {
      await handleIncognitoForget(createMockContext({ character: '__autocomplete_error__' }));

      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.incognitoForget).not.toHaveBeenCalled();
      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Autocomplete was unavailable'),
      });
    });
  });
});
