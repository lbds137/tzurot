/**
 * Tests for repointed `/memory fresh enable|disable|status` handlers.
 *
 * `enable` and `disable` keep calling `enableFresh` / `disableFresh` so
 * separate end times on the incognito switch are preserved, then read the
 * combined state via `getSessionModes`. A failed post-write read never reports
 * the write as failed. `status` delegates to `handleModeStatus` with the
 * pointer line.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleFreshEnable, handleFreshDisable, handleFreshStatus } from './fresh.js';
import { OLD_COMMAND_POINTER } from './modeText.js';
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

interface FreshClientStub {
  enableFresh: ReturnType<typeof vi.fn>;
  disableFresh: ReturnType<typeof vi.fn>;
  getSessionModes: ReturnType<typeof vi.fn>;
}

const EXPIRES_ISO = '2026-12-25T00:00:00.000Z';
const EXPIRES_TS = `<t:${Math.floor(Date.parse(EXPIRES_ISO) / 1000)}:R>`;

function makeRawSession(personalityId: string) {
  return {
    userId: '123456789',
    personalityId,
    enabledAt: '2026-12-24T23:00:00.000Z',
    expiresAt: EXPIRES_ISO,
    duration: '1h',
    timeRemaining: '1h remaining',
  };
}

describe('Memory Fresh Handlers (repointed)', () => {
  const mockEditReply = vi.fn();
  let stub: FreshClientStub;

  beforeEach(() => {
    vi.clearAllMocks();
    stub = {
      enableFresh: vi.fn(),
      disableFresh: vi.fn(),
      getSessionModes: vi.fn(),
    };
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
  });

  function createMockContext(options: { character?: string | null; timeframe?: string }) {
    return {
      user: { id: '123456789', username: 'testuser' },
      interaction: {
        user: { id: '123456789', username: 'testuser' },
        options: {
          getString: (name: string) => {
            if (name === 'character') return options.character ?? null;
            if (name === 'timeframe') return options.timeframe ?? '1h';
            return null;
          },
        },
      },
      editReply: mockEditReply,
    } as unknown as Parameters<typeof handleFreshEnable>[0];
  }

  describe('handleFreshEnable', () => {
    it('keeps enableFresh, reads combined mode, and replies with Fresh copy + pointer', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.enableFresh.mockResolvedValue(
        makeOk({
          session: makeRawSession('personality-uuid-123'),
          timeRemaining: '1h remaining',
          wasAlreadyActive: false,
          message: 'Fresh mode enabled',
        })
      );
      stub.getSessionModes.mockResolvedValue(
        makeOk({
          sessions: [
            {
              personalityId: 'personality-uuid-123',
              mode: 'fresh',
              expiresAt: EXPIRES_ISO,
              nextMode: 'normal',
            },
          ],
          effectiveMode: 'fresh',
        })
      );

      await handleFreshEnable(createMockContext({ character: 'lilith', timeframe: '1h' }));

      expect(stub.enableFresh).toHaveBeenCalledWith({
        personalityId: 'personality-uuid-123',
        duration: '1h',
      });
      expect(stub.getSessionModes).toHaveBeenCalledWith({ personalityId: 'personality-uuid-123' });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(`🌱 **Fresh mode is on for Lilith** · ends ${EXPIRES_TS}`);
      expect(reply).toContain('**This chat is still remembered afterwards.**');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('reports Incognito + off-record note when already off the record', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.enableFresh.mockResolvedValue(
        makeOk({
          session: makeRawSession('personality-uuid-123'),
          timeRemaining: '1h remaining',
          wasAlreadyActive: false,
          message: 'Fresh mode enabled',
        })
      );
      stub.getSessionModes.mockResolvedValue(
        makeOk({
          sessions: [
            {
              personalityId: 'personality-uuid-123',
              mode: 'incognito',
              expiresAt: EXPIRES_ISO,
              nextMode: 'offRecord',
            },
          ],
          effectiveMode: 'incognito',
        })
      );

      await handleFreshEnable(createMockContext({ character: 'lilith', timeframe: '1h' }));

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(`👻 **Incognito is on for Lilith** · ends ${EXPIRES_TS}`);
      expect(reply).toContain(
        'You were already off the record, so nothing from this chat is kept either.'
      );
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('supports the global "all" scope without resolving a personality', async () => {
      stub.enableFresh.mockResolvedValue(
        makeOk({
          session: makeRawSession('all'),
          timeRemaining: 'Until manually disabled',
          wasAlreadyActive: false,
          message: 'Fresh mode enabled',
        })
      );
      stub.getSessionModes.mockResolvedValue(
        makeOk({
          sessions: [
            {
              personalityId: 'all',
              mode: 'fresh',
              expiresAt: null,
              nextMode: null,
            },
          ],
          effectiveMode: 'fresh',
        })
      );

      await handleFreshEnable(createMockContext({ character: 'all', timeframe: 'forever' }));

      expect(mockResolvePersonalityId).not.toHaveBeenCalled();
      expect(stub.enableFresh).toHaveBeenCalledWith({ personalityId: 'all', duration: 'forever' });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(
        '🌱 **Fresh mode is on for all characters** · ends when you turn it off'
      );
    });

    it('never reports write failure when post-write getSessionModes returns an error', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.enableFresh.mockResolvedValue(
        makeOk({
          session: makeRawSession('personality-uuid-123'),
          timeRemaining: '1h remaining',
          wasAlreadyActive: false,
          message: 'Fresh mode enabled',
        })
      );
      stub.getSessionModes.mockResolvedValue(makeErr(500, 'Read failed'));

      await handleFreshEnable(createMockContext({ character: 'lilith', timeframe: '1h' }));

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('Fresh mode was turned on for Lilith');
      expect(reply).not.toContain('Read failed');
      expect(reply).not.toContain('Incognito is on');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('never reports write failure when post-write getSessionModes throws', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.enableFresh.mockResolvedValue(
        makeOk({
          session: makeRawSession('personality-uuid-123'),
          timeRemaining: '1h remaining',
          wasAlreadyActive: false,
          message: 'Fresh mode enabled',
        })
      );
      stub.getSessionModes.mockRejectedValue(new Error('Timeout'));

      await handleFreshEnable(createMockContext({ character: 'lilith', timeframe: '1h' }));

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('Fresh mode was turned on for Lilith');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('renders gateway failure and never claims mode is on when enableFresh fails', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.enableFresh.mockResolvedValue(makeErr(500, 'Gateway down'));

      await handleFreshEnable(createMockContext({ character: 'lilith', timeframe: '1h' }));

      expect(stub.getSessionModes).not.toHaveBeenCalled();
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('Gateway down');
      expect(reply).not.toContain('Fresh mode is on');
      expect(reply).not.toContain('Fresh mode was turned on');
    });
  });

  describe('handleFreshDisable', () => {
    it('disables fresh mode and renders Normal copy + pointer when no other switch is on', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.disableFresh.mockResolvedValue(makeOk({ disabled: true, message: 'Disabled' }));
      stub.getSessionModes.mockResolvedValue(makeOk({ sessions: [], effectiveMode: 'normal' }));

      await handleFreshDisable(createMockContext({ character: 'lilith' }));

      expect(stub.disableFresh).toHaveBeenCalledWith({ personalityId: 'personality-uuid-123' });
      expect(stub.getSessionModes).toHaveBeenCalledWith({ personalityId: 'personality-uuid-123' });
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('✅ **Back to normal with Lilith**');
      expect(reply).not.toContain('stays out of its memory');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('renders Off the record + "This chat is still not kept." when disabling fresh from Incognito', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.disableFresh.mockResolvedValue(makeOk({ disabled: true, message: 'Disabled' }));
      stub.getSessionModes.mockResolvedValue(
        makeOk({
          sessions: [
            {
              personalityId: 'personality-uuid-123',
              mode: 'offRecord',
              expiresAt: EXPIRES_ISO,
              nextMode: 'normal',
            },
          ],
          effectiveMode: 'offRecord',
        })
      );

      await handleFreshDisable(createMockContext({ character: 'lilith' }));

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain(`🤫 **You're off the record with Lilith** · ends ${EXPIRES_TS}`);
      expect(reply).toContain('This chat is still not kept.');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('never reports write failure when post-write getSessionModes fails on disable', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.disableFresh.mockResolvedValue(makeOk({ disabled: true, message: 'Disabled' }));
      stub.getSessionModes.mockResolvedValue(makeErr(500, 'Read failed'));

      await handleFreshDisable(createMockContext({ character: 'lilith' }));

      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('Fresh mode was turned off for Lilith');
      expect(reply).not.toContain('Read failed');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });
  });

  describe('handleFreshStatus', () => {
    it('delegates to handleModeStatus and appends the pointer line', async () => {
      stub.getSessionModes.mockResolvedValue(makeOk({ sessions: [], effectiveMode: null }));

      await handleFreshStatus(createMockContext({ character: null }));

      expect(stub.getSessionModes).toHaveBeenCalledWith({});
      const reply = (mockEditReply.mock.calls[0]?.[0] as { content: string }).content;
      expect(reply).toContain('No mode is on. Characters remember you and your chats as usual.');
      expect(reply.endsWith(OLD_COMMAND_POINTER)).toBe(true);
    });

    it('passes the resolved character as a status filter', async () => {
      mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
      mockGetPersonalityName.mockResolvedValue('Lilith');
      stub.getSessionModes.mockResolvedValue(makeOk({ sessions: [], effectiveMode: 'normal' }));

      await handleFreshStatus(createMockContext({ character: 'lilith' }));

      expect(stub.getSessionModes).toHaveBeenCalledWith({ personalityId: 'personality-uuid-123' });
    });
  });
});
