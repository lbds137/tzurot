/**
 * Unit tests for `/memory mode set` and `/memory mode status` handlers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GatewayApiError } from '@tzurot/clients';
import { handleModeSet, handleModeStatus } from './mode.js';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';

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

const mockResolvePersonalityId = vi.fn();
const mockGetPersonalityName = vi.fn();
vi.mock('./autocomplete.js', () => ({
  resolvePersonalityId: (...args: unknown[]) => mockResolvePersonalityId(...args),
  getPersonalityName: (...args: unknown[]) => mockGetPersonalityName(...args),
}));

interface ModeClientStub {
  setSessionMode: ReturnType<typeof vi.fn>;
  getSessionModes: ReturnType<typeof vi.fn>;
}

const EXPIRES_ISO = '2026-12-25T00:00:00.000Z';
const EXPIRES_TS = `<t:${Math.floor(Date.parse(EXPIRES_ISO) / 1000)}:R>`;

describe('Memory Mode Handlers', () => {
  const mockEditReply = vi.fn();
  let stub: ModeClientStub;

  beforeEach(() => {
    vi.clearAllMocks();
    stub = {
      setSessionMode: vi.fn(),
      getSessionModes: vi.fn(),
    };
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
  });

  function createMockContext(options: {
    mode?: string | null;
    character?: string | null;
    timeframe?: string | null;
  }) {
    return {
      user: { id: '123456789', username: 'testuser' },
      interaction: {
        user: { id: '123456789', username: 'testuser' },
        options: {
          getString: (name: string) => {
            if (name === 'mode') return options.mode ?? null;
            if (name === 'character') return options.character ?? null;
            if (name === 'timeframe') return options.timeframe ?? null;
            return null;
          },
        },
      },
      editReply: mockEditReply,
    } as unknown as Parameters<typeof handleModeSet>[0];
  }

  describe('handleModeSet', () => {
    it('calls setSessionMode once and builds reply from the gateway response', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'pers-uuid-1' });
      mockGetPersonalityName.mockResolvedValue('Local Cache Name');
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'pers-uuid-1',
          personalityName: 'Server Canonical Name',
          previousMode: 'normal',
          entry: {
            personalityId: 'pers-uuid-1',
            mode: 'fresh',
            expiresAt: EXPIRES_ISO,
            nextMode: 'normal',
          },
          effectiveMode: 'fresh',
        })
      );

      await handleModeSet(
        createMockContext({ mode: 'fresh', character: 'lilith', timeframe: '1h' })
      );

      expect(stub.setSessionMode).toHaveBeenCalledTimes(1);
      expect(stub.setSessionMode).toHaveBeenCalledWith({
        personalityId: 'pers-uuid-1',
        mode: 'fresh',
        duration: '1h',
      });
      expect(stub.getSessionModes).not.toHaveBeenCalled();
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(
        `🌱 **Fresh mode is on for Server Canonical Name** · ends ${EXPIRES_TS}`
      );
    });

    it('defaults duration to forever when timeframe is omitted for non-normal modes', async () => {
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'all',
          personalityName: null,
          previousMode: 'normal',
          entry: {
            personalityId: 'all',
            mode: 'offRecord',
            expiresAt: null,
            nextMode: null,
          },
          effectiveMode: 'offRecord',
        })
      );

      await handleModeSet(
        createMockContext({ mode: 'offRecord', character: 'all', timeframe: null })
      );

      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.setSessionMode).toHaveBeenCalledWith({
        personalityId: 'all',
        mode: 'offRecord',
        duration: 'forever',
      });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(
        "🤫 **You're off the record with all characters** · ends when you turn it off"
      );
    });

    it('omits duration when setting normal mode even if timeframe was passed', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'pers-uuid-1' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'pers-uuid-1',
          personalityName: 'Lilith',
          previousMode: 'incognito',
          entry: {
            personalityId: 'pers-uuid-1',
            mode: 'normal',
            expiresAt: null,
            nextMode: null,
          },
          effectiveMode: 'normal',
        })
      );

      await handleModeSet(
        createMockContext({ mode: 'normal', character: 'lilith', timeframe: '1h' })
      );

      expect(stub.setSessionMode).toHaveBeenCalledWith({
        personalityId: 'pers-uuid-1',
        mode: 'normal',
      });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('✅ **Back to normal with Lilith**');
      expect(reply).toContain('What you said while Incognito was on stays out of its memory.');
    });

    it('fetches global all session and renders the all-is-stricter line when effectiveMode !== entry.mode', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'pers-uuid-1' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'pers-uuid-1',
          personalityName: 'Lilith',
          previousMode: 'normal',
          entry: {
            personalityId: 'pers-uuid-1',
            mode: 'normal',
            expiresAt: null,
            nextMode: null,
          },
          effectiveMode: 'incognito',
        })
      );
      stub.getSessionModes.mockResolvedValue(
        makeOk({
          sessions: [
            {
              personalityId: 'all',
              mode: 'incognito',
              expiresAt: EXPIRES_ISO,
              nextMode: 'normal',
            },
          ],
          effectiveMode: 'incognito',
        })
      );

      await handleModeSet(createMockContext({ mode: 'normal', character: 'lilith' }));

      expect(stub.getSessionModes).toHaveBeenCalledWith({ personalityId: 'all' });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(
        `You set Normal for Lilith, but Incognito is on for all characters until ${EXPIRES_TS}, so Incognito applies here too.`
      );
      expect(reply).not.toContain('Back to normal');
    });

    it('still confirms the write with a clean fallback when the secondary all read fails', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'pers-uuid-1' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.setSessionMode.mockResolvedValue(
        makeOk({
          personalityId: 'pers-uuid-1',
          personalityName: 'Lilith',
          previousMode: 'normal',
          entry: {
            personalityId: 'pers-uuid-1',
            mode: 'fresh',
            expiresAt: EXPIRES_ISO,
            nextMode: 'normal',
          },
          effectiveMode: 'incognito',
        })
      );
      stub.getSessionModes.mockResolvedValue(makeErr(500, 'Redis blip'));

      await handleModeSet(
        createMockContext({ mode: 'fresh', character: 'lilith', timeframe: '1h' })
      );

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(
        'You set Fresh for Lilith, but a stricter mode is on for all characters, so Incognito applies here too.'
      );
    });

    it('never claims a mode is on or off when the gateway fails', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'pers-uuid-1' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.setSessionMode.mockResolvedValue(makeErr(500, 'Server error'));

      await handleModeSet(
        createMockContext({ mode: 'incognito', character: 'lilith', timeframe: '1h' })
      );

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('Server error');
      expect(reply).not.toContain('is on for');
      expect(reply).not.toContain('Back to normal');
    });

    it('handles write timeout without claiming success', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'pers-uuid-1' });
      stub.setSessionMode.mockRejectedValue(
        new GatewayApiError('Failed to set mode: 0 - timed out', 0, 'timeout')
      );

      await handleModeSet(
        createMockContext({ mode: 'fresh', character: 'lilith', timeframe: '1h' })
      );

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('may still be applying');
      expect(reply).not.toContain('Fresh mode is on');
    });

    it('rejects unknown characters without calling setSessionMode', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'not-found' });

      await handleModeSet(
        createMockContext({ mode: 'fresh', character: 'nobody', timeframe: '1h' })
      );

      expect(stub.setSessionMode).not.toHaveBeenCalled();
      expect(mockEditReply).toHaveBeenCalledWith({ content: expect.stringContaining('nobody') });
    });
  });

  describe('handleModeStatus', () => {
    it('calls getSessionModes({}) when character is omitted or "all"', async () => {
      stub.getSessionModes.mockResolvedValue(makeOk({ sessions: [], effectiveMode: null }));

      await handleModeStatus(createMockContext({ character: null }));
      expect(stub.getSessionModes).toHaveBeenCalledWith({});
      expect(mockEditReply).toHaveBeenCalledWith({
        content: 'No mode is on. Characters remember you and your chats as usual.',
      });

      vi.clearAllMocks();
      stub.getSessionModes.mockResolvedValue(makeOk({ sessions: [], effectiveMode: null }));
      await handleModeStatus(createMockContext({ character: 'ALL' }));
      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.getSessionModes).toHaveBeenCalledWith({});
    });

    it('resolves character names and renders mixed sessions including nextMode', async () => {
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.getSessionModes.mockResolvedValue(
        makeOk({
          sessions: [
            {
              personalityId: 'pers-uuid-1',
              mode: 'incognito',
              expiresAt: EXPIRES_ISO,
              nextMode: 'offRecord',
            },
            {
              personalityId: 'all',
              mode: 'offRecord',
              expiresAt: null,
              nextMode: null,
            },
          ],
          effectiveMode: null,
        })
      );

      await handleModeStatus(createMockContext({ character: null }));

      expect(mockGetPersonalityName).toHaveBeenCalledTimes(1);
      expect(mockGetPersonalityName).toHaveBeenCalledWith(expect.anything(), 'pers-uuid-1');
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(
        `👻 **Incognito** with Lilith until ${EXPIRES_TS}, then Off the record`
      );
      expect(reply).toContain(
        '🤫 **Off the record** with all characters · ends when you turn it off'
      );
    });

    it('queries a specific character and includes its effectiveMode and optional trailingNote', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'pers-uuid-1' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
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

      await handleModeStatus(createMockContext({ character: 'lilith' }), 'Trailing pointer');

      expect(stub.getSessionModes).toHaveBeenCalledWith({ personalityId: 'pers-uuid-1' });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('🤫 **Off the record** applies to Lilith.');
      expect(reply).toContain(
        '🤫 **Off the record** with all characters · ends when you turn it off'
      );
      expect(reply.endsWith('Trailing pointer')).toBe(true);
    });

    it('renders gateway failure on status error', async () => {
      stub.getSessionModes.mockResolvedValue(makeErr(500, 'Down'));

      await handleModeStatus(createMockContext({ character: null }));

      expect(mockEditReply).toHaveBeenCalledWith({
        content: expect.stringContaining('Down'),
      });
    });
  });
});
