---
id: TASK-1726
title: >-
  Someday: private local-model provider over a secure channel from the owner
  home GPU
status: To Do
assignee: []
created_date: '2026-12-09T07:25:33Z'
updated_date: '2026-12-09T07:29:19Z'
labels:
  - area:ai-worker
  - size:L
  - state:owner
dependencies: []
priority: medium
ordinal: 1697000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner wants, someday, to use her local model inside Tzurot, private to her user. Her words (relayed by the Deck session, 2026-12-09): "that would involve a secure channel from my machine to Railway". The model handles one request at a time. No work now; this is the idea and its open choices.

What (engineering sketch, not verified beyond one grep): ModelFactory already takes OpenAI-compatible baseURLs (services/ai-worker/src/services/ModelFactory.ts; the OpenRouter and z.ai paths are in ModelFactory.test.ts). Ollama speaks that API, so on the Tzurot side it is one more provider with a baseURL, gated to the owner user id only, concurrency 1.
Channel, preferred: Tailscale in the ai-worker container (userspace networking, tagged auth key), tailnet ACLs allowing only that tag to reach one port on the GPU machine. No public exposure.
Channel, alternative: a home agent that long-polls an authenticated api-gateway endpoint over outbound HTTPS. More Tzurot code, no Railway network change.
Home side: a small gate that takes the same GPU lock as the Hub chat (~/.local/state/gemma/gpu.lock), so Tzurot turns queue behind evals and workers. Deck Platform owns that side.

Owner question: when the home machine is asleep or busy, fall back to the normal model, or reply local model unavailable?
Recommendation: local model unavailable (no silent spend or behavior change on the normal path); decide with the owner at design time.

Acceptance: a design doc with the channel choice, the fallback ruling, and the gate contract, before any build.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Note 2026-12-09 (owner, relayed by the Deck session): Tailscale is the chosen channel. Fallback ruling: a skipped or unavailable local model falls back like any other model, through the existing fallback path, with a unique short footer status. Exact wording is a taste call to propose to the owner at build time. Sizing: size stays L, since it spans the ai-worker provider, the Tailscale container and ACLs, and a Deck Platform gate, and it needs a design doc. Priority stays low because it is not modest.

Note 2026-12-09 (owner, relayed by the Deck session): the size L is a provisional Haiku estimate, not a stronger-model sizing. Re-size on Opus, or Fable at a tap, at the next Opus-driven Tzurot session, or before anyone orders the work, whichever comes first. Nothing else changes: priority low, state owner.

Note 2026-12-09 (owner, relayed by the Deck session): raised from low to medium. The owner's words: "I'm suddenly a lot more interested in that local lane for Tzurot for my user only task. not tonight but maybe sooner than I had previously thought". Chosen option: "Medium, design next". This supersedes the low priority in the notes above. State stays owner; nothing is built before the design doc.
Next unit after Tzurot's wind-down: (1) the Opus re-size of the size L estimate, and (2) the design doc covering the Tailscale channel, the fallback-with-footer rule, and the GPU-lock gate contract. DP twin: DP TASK-724, covering the home-side gate, the tailnet ACL and the GPU lock. Dependency: DP TASK-701 (the refusal check with Tzurot's real prompt) comes first, so the design knows which model it targets.
<!-- SECTION:NOTES:END -->
