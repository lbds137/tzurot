---
id: doc-11
title: 'Theme: Next-Gen AI Capabilities'
type: other
created_date: '2026-07-28 11:11'
---

### Theme: Next-Gen AI Capabilities

_Focus: future AI features — agentic scaffolding and its tool consumers (web search/fetch, deep research, media generation), plus advanced prompt techniques._

#### Advanced Prompt Features

_SillyTavern-inspired prompt engineering._

- ~~**Lorebooks / Sticky Context**~~ — MIGRATED to `doc-88` (Knowledge Store, 2026-08-31): keyword-triggered injection is the degenerate no-embedding case of that theme; design there decides whether keyword and vector tiers coexist
- **Author's Note Depth Injection** - Insert notes at configurable depth in conversation
- **Dynamic Directive Injection** - Anti-sycophancy prompt techniques

#### Agentic Features

_Self-directed personality behaviors. The scaffolding is the boulder — everything below it registers as a tool once the loop exists (user framing 2026-07-03: agentic features BLOCK image/video generation and web tools)._

- **Agentic Scaffolding** — **DESIGN ACCEPTED 2026-07-05 (boulder #4)**: [`docs/proposals/backlog/agentic-scaffolding.md`](../../docs/proposals/backlog/agentic-scaffolding.md) governs — hand-rolled loop on @langchain/core vocabulary (createAgent re-open triggers named), final-turn protocol, wall-clock budget, v1 tools = recall_memories → web_search → generate_image, toolsEnabled/toolSettings gating, ephemeral tool turns + history usage-note, transcript → /inspect. The design hazards this entry tracked (hallucinated tool XML, real-vs-fake intent, pipeline-seam fragility, contract-suite prerequisite) are all disposed in the artifact (§3.5 landmines, Phase 0). Implementation phases pull from artifact §5.
- **Web search tool** — artifact Phase 1 (`openrouter:web_search` server tool; execution-locus spike in Phase 0)
- **Web page fetch tool** - fetch a link the user shared so the character can read it. **User-agent policy (user decision 2026-07-03)**: use a browser-like user agent that passes AI blockers — these fetches are USER-INITIATED (a person asking a character to look at a link they shared is one step removed from that person visiting the page themselves), not autonomous crawling. Boundary: only fetch on explicit user request; SSRF rules from `00-critical.md` apply (encode all dynamic URL parts, validate schemes).
- **Deep research agent (user request 2026-07-03)** - a character acting as a multi-step research agent (plan → search → read → synthesize → cite), the way OpenAI / Anthropic / Google ship "deep research" today. **Distinct from the two single-shot web tools above** — this is a bounded sub-agent loop (many searches + fetches + reasoning over minutes), NOT one lookup, so it needs its own handling: long-running-job semantics well past Discord's window (progress updates, cancellation), an iteration/cost budget, and source-citation output. **Method (REQUIRED before design)**: research the state of the art — how the major providers structure deep-research loops, what's become the industry-standard shape — and align with it rather than inventing our own. Sits on top of the agentic scaffolding (it IS the scaffolding's most demanding consumer); a candidate boulder-design input, not a quick add.
- **Astrology tools over MCP (Lila, 2026-12-17)** - give characters access to Mazalot (`lbds137/mazalot`, the astrology spin-off), which is planned to expose its calculations as an MCP server. Tzurot would be an MCP client, with each server tool registered in the loop's registry. **This is the trigger for the "MCP client support (nothing to connect it to yet)" line in artifact §4.** **Evaluate-when**: the loop core and `recall_memories` work (artifact Phase 1) and the Mazalot server exists. Design inputs: running it as a separate process keeps the AGPL Swiss Ephemeris library out of this codebase (Deck's reading, not legal advice); the server stores nothing, so whether users' birth data is kept, and whose a character may read, is Tzurot's own data-rights decision (owner call).
- **Dream Sequences** - Self-reflection and memory consolidation
- **Relationship Graphs** - Track relationships between users and personalities

#### Multi-Modality

_Beyond text: voice and images. Gated on agentic scaffolding (media generation = a tool the loop calls)._

- **Image Generation** — artifact Phase 2 (`generate_image` local tool, tool-only surface, caps + in-voice moderation recovery). Each person choosing where their pictures are made, their own endpoint included: TASK-1986 (after 2027-01-11)
- **Video Generation** - same tool-registration shape as image generation once the loop exists

#### Vision as a tool call (post-agentic-Phase-1)

Ingested 2026-07-05 (notes cleanup): once the agentic tool loop runs, image vision should become a `describe_image` tool the model invokes on demand, rather than an unconditional preprocessing step — saves vision calls on messages where the image is decorative, and lets the model ask for re-description with a focus ("what does the sign say?"). Slots into the agentic design's tool roadmap after v1's recall/web/image-gen trio.

#### OpenRouter Agent SDK — evaluation note against the accepted agentic design (2026-07-05 ingest)

`@openrouter/agent` (TypeScript, launched 2026-04-24) is a real agentic loop, not a wrapper: Zod tools + runtime validation, multi-turn tool execution, composable stop conditions incl. `maxCost()`, concurrent text/tool/reasoning streams, per-response cost accounting, human approval gates. It predates the 2026-07-05 agentic adjudication but was NOT in evidence (grounding focused on LangChain/LangGraph per owner direction). **Action at agentic Phase-1 build time**: one honest comparison pass before writing the hand-rolled loop. Prior: the design's rationale likely survives — OpenRouter lock-in (we call z.ai + Gemini direct; guest routing spans providers) and quality-retries-never-re-bill-tools remain the decisive constraints — but "we didn't look" is not an adjudication.

#### Prompt-injection defense in depth — review checklist for the agentic build (owner ingest 2026-10-26)

From a conference slide the owner shared. Premise: assume prompt injection will eventually succeed, and design to contain the blast radius. The moment a character can call tools (web fetch especially, since fetched pages are attacker-authored text), injected instructions can act, not just talk. **Action at agentic Phase 0/1 design review**: check the accepted design against each layer and record the answer in the artifact:

1. **Prevention**: filter input at the gateway (known jailbreak signatures, data-loss scanning of submitted text). It's the weakest layer, so never the only one.
2. **Segregation**: put untrusted content (user messages, fetched pages, tool results) in API-native user/tool roles; never string-concatenate it into the system prompt.
3. **Containment**: give each tool the minimum permissions it needs; any action that sends data outside the system needs human confirmation (in Discord, an explicit confirm from the invoking user).
4. **One-way flow**: information may enter the loop, but no tool should let the agent carry data out (no arbitrary outbound URLs carrying conversation or memory content, no cross-user memory reads).
5. **Deterministic backend validation**: high-risk actions are checked by an out-of-band policy gate in code (e.g. api-gateway authorization on every tool-backed write), never by the model's own judgment.

#### OpenRouter video generation API (2026-07-05 ingest)

Unified text/image→video API (Seedance 2.0, Veo 3.1, Wan 2.7, Sora 2 Pro...), async job tracking + capability discovery. Extends the accepted agentic design's `generate_image` tool family naturally (`generate_video` = same tool shape, longer job). File under v2 tools; no action until image-gen ships.

#### Aventura (prior art, 2026-07-05 ingest)

Desktop/Android AI roleplay client (active, v0.7.6): autonomous lorebook/world-state agent + auto chapter summarization for long-narrative coherence — one working reference for the memory design's lore-book and consolidation phases. Study, don't adopt.

## Moved from cold/queue.md (2026-10-05 backlog cleanup)

- **Next-Gen AI Capabilities** (`doc-11`) — agentic scaffolding (**DESIGN ACCEPTED 2026-07-05**, boulder #4: hand-rolled loop on @langchain/core vocabulary, final-turn protocol, wall-clock budget, v1 tools = recall_memories → web_search → generate_image), web search/fetch, deep research agent, advanced prompt features. **Gate: doc-12 shipped + the artifact's own Phase-0 contract suite.** The Lorebooks line migrates to doc-88.
