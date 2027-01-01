import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockSet, mockGet, mockUpdate, mockFindByMessageId } = vi.hoisted(() => ({
  mockSet: vi.fn(),
  mockGet: vi.fn(),
  mockUpdate: vi.fn(),
  mockFindByMessageId: vi.fn(),
}));

vi.mock('../../utils/dashboard/index.js', () => ({
  getSessionManager: () => ({
    set: mockSet,
    get: mockGet,
    update: mockUpdate,
    findByMessageId: mockFindByMessageId,
  }),
}));

import {
  saveHistoryBrowseSession,
  findHistoryBrowseSessionByMessage,
  updateHistoryBrowseSessionPage,
  HISTORY_BROWSE_ENTITY_TYPE,
  type HistoryListSession,
} from './browseSession.js';

describe('browseSession', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe('saveHistoryBrowseSession', () => {
    it('persists a browse session with messageId as entityId', async () => {
      mockSet.mockResolvedValue({});
      const data: HistoryListSession = {
        kind: 'browse',
        personalitySlug: 'lilith',
        personalityName: 'Lilith',
        channelId: 'ch-1',
        currentPage: 0,
      };

      await saveHistoryBrowseSession({
        userId: 'user-1',
        messageId: 'msg-1',
        channelId: 'ch-1',
        data,
      });

      expect(mockSet).toHaveBeenCalledTimes(1);
      expect(mockSet).toHaveBeenCalledWith({
        userId: 'user-1',
        entityType: HISTORY_BROWSE_ENTITY_TYPE,
        entityId: 'msg-1',
        data,
        messageId: 'msg-1',
        channelId: 'ch-1',
      });
    });
  });

  describe('findHistoryBrowseSessionByMessage', () => {
    it('forwards the messageId and returns the session when one exists', async () => {
      const session = { data: { kind: 'browse', currentPage: 2 } };
      mockFindByMessageId.mockResolvedValue(session);

      const result = await findHistoryBrowseSessionByMessage('msg-1');

      expect(result).toBe(session);
      expect(mockFindByMessageId).toHaveBeenCalledWith('msg-1');
    });

    it('returns null when the session is expired or absent', async () => {
      mockFindByMessageId.mockResolvedValue(null);

      const result = await findHistoryBrowseSessionByMessage('msg-missing');

      expect(mockFindByMessageId).toHaveBeenCalledWith('msg-missing');
      expect(result).toBeNull();
    });
  });

  describe('updateHistoryBrowseSessionPage', () => {
    it('returns false and does not update when the session is gone', async () => {
      mockGet.mockResolvedValue(null);

      const result = await updateHistoryBrowseSessionPage({
        userId: 'user-1',
        messageId: 'msg-missing',
        newPage: 1,
      });

      expect(result).toBe(false);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('updates the page and preserves the other session fields', async () => {
      mockGet.mockResolvedValue({
        data: {
          kind: 'browse',
          personalitySlug: 'lilith',
          personalityName: 'Lilith',
          channelId: 'ch-1',
          currentPage: 0,
        },
      });

      const updated = await updateHistoryBrowseSessionPage({
        userId: 'user-1',
        messageId: 'msg-1',
        newPage: 3,
      });

      expect(updated).toBe(true);
      expect(mockUpdate).toHaveBeenCalledWith('user-1', HISTORY_BROWSE_ENTITY_TYPE, 'msg-1', {
        kind: 'browse',
        personalitySlug: 'lilith',
        personalityName: 'Lilith',
        channelId: 'ch-1',
        currentPage: 3,
      });
    });

    it('returns true after a successful update', async () => {
      mockGet.mockResolvedValue({
        data: {
          kind: 'browse',
          personalitySlug: 'lilith',
          personalityName: 'Lilith',
          channelId: 'ch-1',
          currentPage: 0,
        },
      });
      mockUpdate.mockResolvedValue({});

      const updated = await updateHistoryBrowseSessionPage({
        userId: 'user-1',
        messageId: 'msg-1',
        newPage: 1,
      });

      expect(updated).toBe(true);
    });
  });
});
