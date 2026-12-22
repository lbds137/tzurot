import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import {
  attachmentArb,
  describableReferenceNumbers,
  envelopeContextArb,
} from './jobContextArbitraries.js';

// Deterministic gate: pinned seed (FC_SEED overrides for exploration).
fc.configureGlobal({ seed: Number(process.env.FC_SEED ?? 0x715a), numRuns: 100 });

describe('jobContextArbitraries', () => {
  // Schema-acceptance properties live in the api-gateway property test —
  // this package deliberately stays off @tzurot/common-types (see module doc).
  it('envelopeContextArb always carries the envelope invariant structurally', () => {
    fc.assert(
      fc.property(envelopeContextArb(), context => {
        expect(context.kind).toBe('envelope');
        expect(context.rawAssemblyInputs).toBeDefined();
        expect(context.rawAssemblyInputs?.rawMessageContent.length).toBeGreaterThan(0);
      })
    );
  });

  it('reference numbers are unique crawl-order within a generated envelope', () => {
    fc.assert(
      fc.property(envelopeContextArb(), context => {
        const refs = context.rawAssemblyInputs?.rawReferencedMessages ?? [];
        const numbers = refs.map(r => r.referenceNumber);
        expect(new Set(numbers).size).toBe(numbers.length);
      })
    );
  });

  it('describableReferenceNumbers selects image references and voice-message audio references', () => {
    fc.assert(
      fc.property(envelopeContextArb(), context => {
        const refs = context.rawAssemblyInputs?.rawReferencedMessages ?? [];
        const oracle = describableReferenceNumbers(context);
        for (const ref of refs) {
          const hasDescribable = (ref.attachments ?? []).some(a =>
            a.contentType.startsWith('audio/')
              ? a.isVoiceMessage === true
              : a.contentType.startsWith('image/')
          );
          expect(oracle.includes(ref.referenceNumber)).toBe(hasDescribable);
        }
      })
    );
  });

  it('attachmentArb(describableOnly) never yields ignored content types', () => {
    fc.assert(
      fc.property(attachmentArb({ describableOnly: true }), att => {
        expect(att.contentType.startsWith('image/') || att.contentType.startsWith('audio/')).toBe(
          true
        );
      })
    );
  });

  it('attachmentArb never flags a non-audio attachment as a voice message', () => {
    fc.assert(
      fc.property(attachmentArb(), att => {
        expect(typeof att.isVoiceMessage).toBe('boolean');
        if (!att.contentType.startsWith('audio/')) {
          expect(att.isVoiceMessage).toBe(false);
        }
      })
    );
  });
});
