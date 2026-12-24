/**
 * The full result-metadata → sendResponse passthrough (footer, modes, TTS).
 * One definition, spread at every success-path call site, so a new metadata
 * field can't silently reach one delivery path but not the others. Error
 * paths forward a narrower subset via their own builder
 * (`buildErrorResultMetadataPassthrough`, below), which DERIVES that subset
 * from this builder's own output by omitting `routedModel` and the three TTS
 * fields (`ttsAudioKey`, `ttsAudioContentType`, `ttsNotices`). Deriving by
 * omission means a new field added to the success builder reaches the error
 * delivery paths by default, and the omission list is the only thing to keep
 * up to date. Those four omissions are inherited from what the error delivery
 * sites already forwarded before this builder existed, not re-decided here.
 * `thinkingContent` is deliberately NOT forwarded by either
 * builder: delivery has no renderer for it, and the persistence paths read it
 * from result.metadata directly.
 */

import { type QuotaFallbackCategoryValue } from '@tzurot/common-types/constants/error';
import { type FooterStyle } from '@tzurot/common-types/constants/footerVocabulary';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { type IncognitoKind } from '@tzurot/common-types/types/schemas/message';

export interface ResultMetadataPassthrough {
  modelUsed?: string;
  routedModel?: string;
  providerUsed?: string;
  fallbackProviderAttempted?: string;
  fallbackFromProvider?: string;
  fallthroughTriggered?: boolean;
  quotaFallback?: {
    fromModel: string;
    category: QuotaFallbackCategoryValue;
  };
  /** z.ai piggyback admission denied (footer's temporary-unavailability note). */
  piggybackSkipped?: boolean;
  /** The denied piggyback model id, meaningful only alongside `piggybackSkipped`. */
  piggybackModel?: string;
  isGuestMode?: boolean;
  freshModeEnabled?: boolean;
  incognitoModeActive?: boolean;
  incognitoKind?: IncognitoKind;
  footerStyle?: FooterStyle;
  /** Error turns only: the failure the footer's `Failed:` line names. */
  failure?: { category: string; referenceId?: string };
  ttsAudioKey?: string;
  ttsAudioContentType?: string;
  ttsNotices?: string[];
}

export function buildResultMetadataPassthrough(
  result: LLMGenerationResult
): ResultMetadataPassthrough {
  return {
    modelUsed: result.metadata?.modelUsed,
    routedModel: result.metadata?.routedModel,
    providerUsed: result.metadata?.providerUsed,
    fallbackProviderAttempted: result.metadata?.fallbackProviderAttempted,
    fallbackFromProvider: result.metadata?.fallbackFromProvider,
    fallthroughTriggered: result.metadata?.fallthroughTriggered,
    quotaFallback: result.metadata?.quotaFallback,
    piggybackSkipped: result.metadata?.piggybackSkipped,
    piggybackModel: result.metadata?.piggybackModel,
    isGuestMode: result.metadata?.isGuestMode,
    freshModeEnabled: result.metadata?.freshModeEnabled,
    incognitoModeActive: result.metadata?.incognitoModeActive,
    incognitoKind: result.metadata?.incognitoKind,
    footerStyle: result.metadata?.footerStyle,
    ttsAudioKey: result.metadata?.ttsAudioKey,
    ttsAudioContentType: result.metadata?.ttsAudioContentType,
    ttsNotices: result.metadata?.ttsNotices,
  };
}

export type ErrorResultMetadataPassthrough = Omit<
  ResultMetadataPassthrough,
  'routedModel' | 'ttsAudioKey' | 'ttsAudioContentType' | 'ttsNotices'
>;

/**
 * The error-path subset, plus `failure` from the result's `errorInfo`, which
 * the footer renders as `Failed: <reason> · ref <id>`. Only this builder sets
 * `failure`: a success result has no error to name.
 */
export function buildErrorResultMetadataPassthrough(
  result: LLMGenerationResult
): ErrorResultMetadataPassthrough {
  const {
    routedModel: _routedModel,
    ttsAudioKey: _ttsAudioKey,
    ttsAudioContentType: _ttsAudioContentType,
    ttsNotices: _ttsNotices,
    ...rest
  } = buildResultMetadataPassthrough(result);
  const errorInfo = result.errorInfo;
  return errorInfo === undefined
    ? rest
    : { ...rest, failure: { category: errorInfo.category, referenceId: errorInfo.referenceId } };
}
