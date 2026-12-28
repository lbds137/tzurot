/**
 * Tests for Dashboard Modal Submit Helpers
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ModalSubmitInteraction } from 'discord.js';
import { extractAndMergeSectionValues, filterChangedSectionValues } from './modalHelpers.js';
import type { DashboardConfig, SectionDefinition } from './types.js';
import { SectionStatus } from './types.js';

// Mock extractModalValues from ModalFactory while keeping the real collectInitialValues.
vi.mock('./ModalFactory.js', async () => {
  const actual = await vi.importActual<typeof import('./ModalFactory.js')>('./ModalFactory.js');
  return {
    ...actual,
    extractModalValues: vi.fn(),
  };
});

// Import after mocking
import { extractModalValues } from './ModalFactory.js';

interface TestData {
  name: string;
  description: string;
  model: string;
}

const testSection: SectionDefinition<TestData> = {
  id: 'identity',
  label: '🏷️ Identity',
  fieldIds: ['name', 'description'],
  fields: [
    { id: 'name', label: 'Name', style: 'short' as const, required: true, maxLength: 100 },
    { id: 'description', label: 'Description', style: 'paragraph' as const, maxLength: 4000 },
  ],
  getStatus: () => SectionStatus.COMPLETE,
  getPreview: (data: TestData) => data.name,
};

const testConfig: DashboardConfig<TestData> = {
  entityType: 'test',
  getTitle: (data: TestData) => data.name,
  sections: [testSection],
};

describe('extractAndMergeSectionValues', () => {
  const mockInteraction = {
    fields: {
      getTextInputValue: vi.fn(),
    },
  } as unknown as ModalSubmitInteraction;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should extract values and merge with current data', () => {
    vi.mocked(extractModalValues).mockReturnValue({
      name: 'Updated Name',
      description: 'New description',
    });

    const currentData: Partial<TestData> = {
      name: 'Old Name',
      model: 'gpt-4',
    };

    const result = extractAndMergeSectionValues(
      mockInteraction,
      testConfig,
      'identity',
      currentData
    );

    expect(result).not.toBeNull();
    expect(result!.section).toBe(testSection);
    expect(result!.merged).toEqual({
      name: 'Updated Name',
      description: 'New description',
      model: 'gpt-4',
    });
    expect(extractModalValues).toHaveBeenCalledWith(mockInteraction, ['name', 'description']);
  });

  it('should return null for unknown section', () => {
    const result = extractAndMergeSectionValues(mockInteraction, testConfig, 'nonexistent', {});

    expect(result).toBeNull();
    expect(extractModalValues).not.toHaveBeenCalled();
  });

  it('should handle empty current data', () => {
    vi.mocked(extractModalValues).mockReturnValue({
      name: 'New Name',
    });

    const result = extractAndMergeSectionValues(mockInteraction, testConfig, 'identity', {});

    expect(result).not.toBeNull();
    expect(result!.merged).toEqual({ name: 'New Name' });
  });
});

describe('filterChangedSectionValues', () => {
  interface FilterData {
    [key: string]: unknown;
    name: string;
    bio: string | null;
    tags: string[];
    shortNote: string | null;
  }

  const section: SectionDefinition<FilterData> = {
    id: 'details',
    label: 'Details',
    fieldIds: ['name', 'bio', 'tags', 'shortNote'],
    fields: [
      { id: 'name', label: 'Name', style: 'short' as const, required: true, maxLength: 100 },
      { id: 'bio', label: 'Bio', style: 'paragraph' as const, maxLength: 4000 },
      { id: 'tags', label: 'Tags', style: 'short' as const, maxLength: 100 },
      { id: 'shortNote', label: 'Note', style: 'short' as const, maxLength: 5 },
    ],
    getStatus: () => SectionStatus.COMPLETE,
    getPreview: (data: FilterData) => data.name,
  };

  it('omits unchanged strings and keeps changed or cleared strings', () => {
    const result = filterChangedSectionValues(
      section,
      { name: 'Luna', bio: '', shortNote: 'Hello' },
      { name: 'Luna', bio: 'Old bio', shortNote: 'Old' }
    );

    expect(result).toEqual({ bio: '', shortNote: 'Hello' });
  });

  it('omits unchanged null and undefined fields submitted as empty strings', () => {
    const result = filterChangedSectionValues(
      section,
      { name: 'Luna', bio: '', shortNote: '' },
      { name: 'Luna', bio: null, shortNote: undefined }
    );

    expect(result).toEqual({});
  });

  it('omits unchanged comma-joined string arrays and keeps cleared arrays', () => {
    expect(
      filterChangedSectionValues(
        section,
        { tags: 'fantasy, sci-fi' as unknown as string[] },
        { tags: ['fantasy', 'sci-fi'] }
      )
    ).toEqual({});

    expect(
      filterChangedSectionValues(
        section,
        { tags: '' as unknown as string[] },
        { tags: ['fantasy', 'sci-fi'] }
      )
    ).toEqual({ tags: '' });
  });

  it('omits an unchanged over-length field matching the truncated modal prefill', () => {
    const result = filterChangedSectionValues(
      section,
      { shortNote: '😀😀abc' },
      { shortNote: '😀😀abcdefg' }
    );

    expect(result).toEqual({});
  });
});
