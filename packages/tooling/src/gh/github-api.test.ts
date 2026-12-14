/**
 * GitHub API Tests
 *
 * Tests for the gh API getters, editPr, and the formatting helpers. The gh
 * CLI is mocked at execFileSync, so no authentication is needed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  REPO,
  editPr,
  formatReviews,
  formatComments,
  getPrAllComments,
  getPrInfo,
  getPrIssueComments,
  getPrLineComments,
  getPrReviews,
} from './github-api.js';

const { execFileSyncMock } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFileSync: execFileSyncMock,
}));

describe('gh API calls', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset();
  });

  describe('GET endpoints', () => {
    it('getPrInfo calls the pull endpoint with no -X flag and returns parsed JSON', () => {
      const info = { number: 7, title: 'T', body: 'B', state: 'open', html_url: 'u' };
      execFileSyncMock.mockReturnValue(JSON.stringify(info));

      expect(getPrInfo(7)).toEqual(info);
      expect(execFileSyncMock).toHaveBeenCalledWith(
        'gh',
        ['api', `repos/${REPO}/pulls/7`],
        expect.any(Object)
      );
    });

    it('getPrReviews calls the reviews endpoint and returns parsed JSON', () => {
      const reviews = [{ id: 1 }];
      execFileSyncMock.mockReturnValue(JSON.stringify(reviews));

      expect(getPrReviews(8)).toEqual(reviews);
      expect(execFileSyncMock).toHaveBeenCalledWith(
        'gh',
        ['api', `repos/${REPO}/pulls/8/reviews`],
        expect.any(Object)
      );
    });

    it('getPrLineComments calls the pulls comments endpoint and returns parsed JSON', () => {
      const comments = [{ id: 2 }];
      execFileSyncMock.mockReturnValue(JSON.stringify(comments));

      expect(getPrLineComments(9)).toEqual(comments);
      expect(execFileSyncMock).toHaveBeenCalledWith(
        'gh',
        ['api', `repos/${REPO}/pulls/9/comments`],
        expect.any(Object)
      );
    });

    it('getPrIssueComments calls the issues comments endpoint and returns parsed JSON', () => {
      const comments = [{ id: 3 }];
      execFileSyncMock.mockReturnValue(JSON.stringify(comments));

      expect(getPrIssueComments(10)).toEqual(comments);
      expect(execFileSyncMock).toHaveBeenCalledWith(
        'gh',
        ['api', `repos/${REPO}/issues/10/comments`],
        expect.any(Object)
      );
    });

    it('getPrAllComments returns line comments from pulls and conversation from issues', () => {
      const lineResponse = [{ id: 100, body: 'line body' }];
      const issueResponse = [{ id: 200, body: 'conversation body' }];
      execFileSyncMock
        .mockReturnValueOnce(JSON.stringify(lineResponse))
        .mockReturnValueOnce(JSON.stringify(issueResponse));

      const result = getPrAllComments(11);

      expect(result).toEqual({ line: lineResponse, conversation: issueResponse });
      expect(execFileSyncMock).toHaveBeenNthCalledWith(
        1,
        'gh',
        ['api', `repos/${REPO}/pulls/11/comments`],
        expect.any(Object)
      );
      expect(execFileSyncMock).toHaveBeenNthCalledWith(
        2,
        'gh',
        ['api', `repos/${REPO}/issues/11/comments`],
        expect.any(Object)
      );
    });

    it('propagates an execFileSync throw without swallowing it', () => {
      execFileSyncMock.mockImplementation(() => {
        throw new Error('gh exploded');
      });

      expect(() => getPrInfo(12)).toThrow('gh exploded');
    });
  });

  describe('editPr', () => {
    it('sends -X PATCH with title and body fields', () => {
      execFileSyncMock.mockReturnValue(JSON.stringify({ number: 1 }));

      editPr(1, { title: 'New title', body: 'New body' });

      expect(execFileSyncMock).toHaveBeenCalledWith(
        'gh',
        [
          'api',
          `repos/${REPO}/pulls/1`,
          '-X',
          'PATCH',
          '-f',
          'title=New title',
          '-f',
          'body=New body',
        ],
        expect.any(Object)
      );
    });

    it('omits the body field when only a title is given', () => {
      execFileSyncMock.mockReturnValue(JSON.stringify({ number: 1 }));

      editPr(1, { title: 'Only title' });

      const args = execFileSyncMock.mock.calls[0][1] as string[];
      expect(args).toContain('title=Only title');
      expect(args.some(a => a.startsWith('body='))).toBe(false);
    });

    it('omits the title field when only a body is given', () => {
      execFileSyncMock.mockReturnValue(JSON.stringify({ number: 1 }));

      editPr(1, { body: 'B' });

      const args = execFileSyncMock.mock.calls[0][1] as string[];
      expect(args).toContain('body=B');
      expect(args.some(a => a.startsWith('title='))).toBe(false);
    });

    it('omits the body field when body is an empty string', () => {
      execFileSyncMock.mockReturnValue(JSON.stringify({ number: 1 }));

      editPr(1, { title: 'T', body: '' });

      const args = execFileSyncMock.mock.calls[0][1] as string[];
      expect(args.some(a => a.startsWith('body='))).toBe(false);
    });
  });
});

describe('formatReviews', () => {
  it('should return message for empty reviews', () => {
    const result = formatReviews([]);
    expect(result).toBe('No reviews found.');
  });

  it('should format reviews with user and state', () => {
    const reviews = [
      {
        id: 1,
        user: { login: 'reviewer1' },
        body: 'Looks good!',
        state: 'APPROVED',
        submitted_at: '2024-01-15T10:00:00Z',
      },
    ];
    const result = formatReviews(reviews);
    expect(result).toContain('reviewer1');
    expect(result).toContain('APPROVED');
    expect(result).toContain('Looks good!');
  });

  it('should handle reviews without body', () => {
    const reviews = [
      {
        id: 1,
        user: { login: 'reviewer1' },
        body: '',
        state: 'APPROVED',
        submitted_at: '2024-01-15T10:00:00Z',
      },
    ];
    const result = formatReviews(reviews);
    expect(result).toContain('(no comment)');
  });
});

describe('formatComments', () => {
  it('should return message for empty comments', () => {
    const result = formatComments([]);
    expect(result).toBe('No comments found.');
  });

  it('should format comments with user and body', () => {
    const comments = [
      {
        id: 1,
        user: { login: 'commenter1' },
        body: 'Nice work!',
        created_at: '2024-01-15T10:00:00Z',
      },
    ];
    const result = formatComments(comments);
    expect(result).toContain('commenter1');
    expect(result).toContain('Nice work!');
  });

  it('should include file path and line for line comments', () => {
    const comments = [
      {
        id: 1,
        user: { login: 'commenter1' },
        body: 'Fix this',
        created_at: '2024-01-15T10:00:00Z',
        path: 'src/foo.ts',
        line: 42,
      },
    ];
    const result = formatComments(comments);
    expect(result).toContain('src/foo.ts:42');
  });
});
