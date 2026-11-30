---
id: TASK-1550
title: BYOK opt-out from pinned OpenRouter provider routing
status: In Progress
assignee:
  - Tzurot B
created_date: '2026-11-25T18:16:00Z'
updated_date: '2026-11-30T04:02:00Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1544000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner ruling 2026-11-25 on TASK-1261 (item 4): BYOK users get the pinned routing (provider allowlist, allow_fallbacks false, data_collection deny, forwarder ignore list) by default, and the opt-out ships as a follow-up rather than in the routing PR.

What: a BYOK user setting that drops the pin and the deny for requests on their own key. It needs the explicit BYOK flag the routing PR introduces (ApiKeyResolver.getSystemApiKey fills the system key into modelConfig.apiKey, so apiKey-set is not BYOK). User-visible: a settings surface plus help text explaining the privacy trade.

Acceptance: with the opt-out set, a BYOK request carries no provider block (seam test at OpenRouterFetch); system-key and default BYOK requests are unchanged.

Depends on: the TASK-1261 routing PR (Done).

Re-triage 2026-11-29 (premise correction): the routing PR did NOT introduce a BYOK flag. Routing is unconditional (`buildOpenRouterExtraParams`, services/ai-worker/src/services/ModelFactory.ts:253 calls `resolveOpenRouterProviderRouting(modelName)` for every OpenRouter call; the resolver takes only the model id). This unit must therefore thread a key-source flag into ModelConfig itself. Precedent shape: `apiKeySource: 'user' | 'system'` in services/ai-worker/src/jobs/ImageDescriptionJob.ts:85 and `deriveApiKeySource` used in DependencyStep.ts:322. User-visible (settings surface + privacy help text): restate the semantics to the owner and confirm before building (00-critical § Before Code Changes).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Owner ruling 2026-11-29 (Lila): semantics confirmed. Opt-out is a per-OpenRouter-key toggle under /settings apikey, default off; when on, BYOK requests on that key carry NO provider block (drops the pin, the forwarder ignore list AND data_collection deny together). System-key and guest requests unchanged. Setting is deleted with the key. Help text names the trade (retaining/training hosts and measured-refusing hosts become eligible).
<!-- SECTION:NOTES:END -->
