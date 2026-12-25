/**
 * Tests for Memory Stats Subcommand
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleStats } from './stats.js';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';

// Mock common-types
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

// Mock commandHelpers
const mockCreateInfoEmbed = vi.fn(() => ({
  addFields: vi.fn().mockReturnThis(),
}));
vi.mock('../../utils/commandHelpers.js', () => ({
  createInfoEmbed: (...args: unknown[]) =>
    mockCreateInfoEmbed(...(args as Parameters<typeof mockCreateInfoEmbed>)),
}));

// Mock autocomplete
const mockResolvePersonalityId = vi.fn();
vi.mock('./autocomplete.js', () => ({
  resolvePersonalityId: (...args: unknown[]) => mockResolvePersonalityId(...args),
}));

interface MemoryClientStub {
  getStats: ReturnType<typeof vi.fn>;
}

function createStub(): MemoryClientStub {
  return { getStats: vi.fn() };
}

describe('handleStats', () => {
  const mockEditReply = vi.fn();
  let stub: MemoryClientStub;

  beforeEach(() => {
    vi.clearAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
  });

  function createMockContext(personalitySlug: string = 'lilith') {
    return {
      user: { id: '123456789', username: 'testuser', globalName: 'testuser' },
      interaction: {
        user: { id: '123456789', username: 'testuser' },
        options: {
          getString: (name: string, _required?: boolean) => {
            if (name === 'character') return personalitySlug;
            return null;
          },
        },
      },
      editReply: mockEditReply,
    } as unknown as Parameters<typeof handleStats>[0];
  }

  it('should get stats successfully', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
    stub.getStats.mockResolvedValue(
      makeOk({
        personalityId: 'personality-uuid-123',
        personalityName: 'Lilith',
        personaId: 'persona-123',
        totalCount: 42,
        lockedCount: 5,
        oldestMemory: '2025-01-01T00:00:00.000Z',
        newestMemory: '2025-06-15T12:00:00.000Z',
        freshModeEnabled: false,
        personas: [],
      })
    );

    const context = createMockContext();
    await handleStats(context);

    // Identity carried at the clientsFor boundary; first arg is the bound
    // userClient stub. See gatewayClients.test.ts for the brand-binding contract.
    expect(mockResolvePersonalityId).toHaveBeenCalledWith(expect.any(Object), 'lilith');
    expect(stub.getStats).toHaveBeenCalledWith({ personalityId: 'personality-uuid-123' });
    expect(mockCreateInfoEmbed).toHaveBeenCalledWith(
      'Memory Statistics',
      expect.stringContaining('Lilith')
    );
    expect(mockEditReply).toHaveBeenCalledWith({ embeds: [expect.any(Object)] });
  });

  it('should show fresh mode active indicator', async () => {
    const mockEmbed = { addFields: vi.fn().mockReturnThis() };
    mockCreateInfoEmbed.mockReturnValue(mockEmbed);
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });

    stub.getStats.mockResolvedValue(
      makeOk({
        personalityId: 'personality-uuid-123',
        personalityName: 'Lilith',
        personaId: 'persona-123',
        totalCount: 10,
        lockedCount: 2,
        oldestMemory: '2025-01-01T00:00:00.000Z',
        newestMemory: '2025-06-15T12:00:00.000Z',
        freshModeEnabled: true,
        personas: [],
      })
    );

    const context = createMockContext();
    await handleStats(context);

    expect(mockCreateInfoEmbed).toHaveBeenCalledWith(
      'Memory Statistics',
      expect.stringContaining('**Fresh is on.**')
    );
    expect(mockCreateInfoEmbed).toHaveBeenCalledWith(
      'Memory Statistics',
      expect.stringContaining('recap of recent days')
    );
    expect(mockCreateInfoEmbed).toHaveBeenCalledWith(
      'Memory Statistics',
      expect.stringContaining('other channels')
    );
    expect(mockCreateInfoEmbed).toHaveBeenCalledWith(
      'Memory Statistics',
      expect.stringContaining('Memories are kept.')
    );
  });

  it.each([
    { mode: 'fresh' as const, paragraph: '**Fresh is on.**', label: 'Fresh' },
    {
      mode: 'offRecord' as const,
      paragraph: '**Off the record is on.**',
      label: 'Off the record',
    },
    { mode: 'incognito' as const, paragraph: '**Incognito is on.**', label: 'Incognito' },
    { mode: 'normal' as const, paragraph: undefined, label: 'Normal' },
  ])('names the $mode mode and its paragraph', async ({ mode, paragraph, label }) => {
    const mockEmbed = { addFields: vi.fn().mockReturnThis() };
    mockCreateInfoEmbed.mockReturnValue(mockEmbed);
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });

    stub.getStats.mockResolvedValue(
      makeOk({
        personalityId: 'personality-uuid-123',
        personalityName: 'Lilith',
        personaId: 'persona-123',
        totalCount: 10,
        lockedCount: 2,
        oldestMemory: null,
        newestMemory: null,
        freshModeEnabled: mode === 'fresh' || mode === 'incognito',
        effectiveMode: mode,
        personas: [],
      })
    );

    await handleStats(createMockContext());

    const description = (mockCreateInfoEmbed.mock.calls[0] as unknown as [unknown, string])[1];
    if (paragraph === undefined) {
      expect(description).not.toContain('is on.**');
    } else {
      expect(description).toContain(paragraph);
    }
    const fields = (mockEmbed.addFields.mock.calls[0] ?? []) as unknown as Array<{
      name: string;
      value: string;
    }>;
    expect(fields.find(field => field.name === 'Mode')?.value).toBe(label);
  });

  it('falls back to freshModeEnabled when an older gateway omits effectiveMode', async () => {
    const mockEmbed = { addFields: vi.fn().mockReturnThis() };
    mockCreateInfoEmbed.mockReturnValue(mockEmbed);
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });

    stub.getStats.mockResolvedValue(
      makeOk({
        personalityId: 'personality-uuid-123',
        personalityName: 'Lilith',
        personaId: 'persona-123',
        totalCount: 10,
        lockedCount: 2,
        oldestMemory: null,
        newestMemory: null,
        freshModeEnabled: true,
        personas: [],
      })
    );

    await handleStats(createMockContext());

    expect(mockCreateInfoEmbed).toHaveBeenCalledWith(
      'Memory Statistics',
      expect.stringContaining('**Fresh is on.**')
    );
    const modeField = (
      mockEmbed.addFields.mock.calls as Array<Array<{ name: string; value: string }>>
    )[0].find(field => field.name === 'Mode');
    expect(modeField?.value).toBe('Fresh');
  });

  it('should show no profile message when personaId is null', async () => {
    const mockEmbed = { addFields: vi.fn().mockReturnThis() };
    mockCreateInfoEmbed.mockReturnValue(mockEmbed);
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });

    stub.getStats.mockResolvedValue(
      makeOk({
        personalityId: 'personality-uuid-123',
        personalityName: 'Lilith',
        personaId: null,
        totalCount: 0,
        lockedCount: 0,
        oldestMemory: null,
        newestMemory: null,
        freshModeEnabled: false,
        personas: [],
      })
    );

    const context = createMockContext();
    await handleStats(context);

    expect(mockCreateInfoEmbed).toHaveBeenCalledWith(
      'Memory Statistics',
      expect.stringContaining('No profile configured')
    );

    // Should NOT include Date Range field when totalCount is 0
    const addFieldsCalls = mockEmbed.addFields.mock.calls as Array<
      Array<{ name: string }[] | { name: string }>
    >;
    const allFieldNames = addFieldsCalls.flatMap(call =>
      call.flatMap(fields => (Array.isArray(fields) ? fields.map(f => f.name) : [fields.name]))
    );
    expect(allFieldNames).not.toContain('Date Range');
  });

  it('should handle personality not found from resolver', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'not-found' });

    const context = createMockContext('unknown');
    await handleStats(context);

    expect(mockEditReply).toHaveBeenCalledWith({
      content: expect.stringContaining('unknown'),
    });
    expect(stub.getStats).not.toHaveBeenCalled();
  });

  it('shows "try again" (unavailable), not "not found", when the personality list is unavailable', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'unavailable' });

    const context = createMockContext('lilith');
    await handleStats(context);

    expect(mockEditReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Autocomplete was unavailable'),
    });
    expect(stub.getStats).not.toHaveBeenCalled();
  });

  it('should handle personality not found (404)', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
    stub.getStats.mockResolvedValue(makeErr(404, 'Not found'));

    const context = createMockContext('unknown');
    await handleStats(context);

    expect(mockEditReply).toHaveBeenCalledWith({
      content: expect.stringContaining('not found'),
    });
  });

  it('should handle generic API error', async () => {
    mockResolvePersonalityId.mockResolvedValue({ kind: 'found', id: 'personality-uuid-123' });
    stub.getStats.mockResolvedValue(makeErr(500, 'Server error'));

    const context = createMockContext();
    await handleStats(context);

    expect(mockEditReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Server error'),
    });
  });

  it('should handle exceptions', async () => {
    mockResolvePersonalityId.mockRejectedValue(new Error('Network error'));

    const context = createMockContext();
    await handleStats(context);

    expect(mockEditReply).toHaveBeenCalledWith({
      content: expect.stringContaining('Failed to load the memory stats'),
    });
  });
});
