import { describe, it, expect, vi } from 'vitest';
import type { RawAssemblyInputs } from '@tzurot/common-types/types/schemas/rawEnvelope';
import { enrichEnvelopeRefs } from './envelopeReferenceEnrichment.js';

describe('enrichEnvelopeRefs', () => {
  it('returns undefined when the envelope carries no references', async () => {
    const getMessageByDiscordId = vi.fn();

    const result = await enrichEnvelopeRefs(
      { dataSource: { getMessageByDiscordId } },
      { rawMessageContent: 'x' } as RawAssemblyInputs,
      [],
      undefined
    );

    expect(result).toBeUndefined();
    expect(getMessageByDiscordId).not.toHaveBeenCalled();
  });

  it('returns an empty list for an empty reference snapshot', async () => {
    const result = await enrichEnvelopeRefs(
      { dataSource: { getMessageByDiscordId: vi.fn() } },
      { rawMessageContent: 'x', rawReferencedMessages: [] } as RawAssemblyInputs,
      [],
      { referenceDedupNowMs: 1 }
    );

    expect(result).toEqual([]);
  });
});
