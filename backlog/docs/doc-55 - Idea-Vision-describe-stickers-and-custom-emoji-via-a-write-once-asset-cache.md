---
id: doc-55
title: 'Idea: Vision-describe stickers and custom emoji via a write-once asset cache'
type: other
created_date: '2026-07-30 11:00'
---

_Owner idea 2026-07-30, after #1868 shipped name-only sticker/poll descriptions:
stickers should go through the vision pipeline rather than being reduced to a
name; custom emoji maybe, gated on cost. Owner's own proposal: cache
descriptions in a DB keyed by the asset's snowflake so nothing is re-described.
That instinct is right, and the grounding below makes it cheaper than expected._

**PR-1 SHIPPED 2026-07-30 as #1872** — the sticker half is done and on develop
as the beta.187 capstone. The emoji half, ruled out below (council 4/4), was
REVERSED by the owner on 2026-12-28 (reversal recorded at the proposed-shape
paragraph below), and PR-2 (durable snowflake-keyed table) SHIPPED with it:
`discord_asset_descriptions` landed in PR #3213 and the emoji captions +
per-prompt legend in PR #3215 (both merged 2027-01-01). Both halves are built;
nothing is outstanding in this doc.

## Corrections to this doc, found by building it (#1872)

Recorded so the next reader doesn't re-derive them — and one is a correction to
a correction, which is the more useful lesson:

1. **`VisionDescriptionWriter` exists.** During planning the agent claimed it did
   not, off a single `find -name 'VisionDescriptionWriter*'` that missed
   `services/ai-worker/src/services/context/visionDescriptionWriter.ts` because
   the filename is lowercase. That false absence reached the plan, the PR body,
   and the owner before the round-6 review caught it. This doc was RIGHT.
   (harness `core.md` § Negative existence and the grep rule requires ≥3 vocabulary
   variants, and `00-critical.md` § Don't Present Speculation as Fact adds the
   xray sweep; one case-sensitive `find` is not that.) The real structure
   is two layers: `VisionDescriptionCache` (Redis `vision:canon:{id}`, 1h TTL,
   tier-promoted) caches the description, and
   `VisionDescriptionWriter.persistTriggerDescriptions` upgrades the persisted
   history placeholder afterwards — early-returning when no description was
   produced, which is what makes a wrong placeholder permanent.
2. **"The only genuinely new component is the snowflake-keyed lookup" understated
   it.** Vision auth resolves per request, so the system-key ruling needed an
   explicit force. Worse, `isGuestMode` doubles as a MODEL-TIER selector
   (`selectVisionModel` free-forces at every priority; `composeVisionTiers` picks
   the floor from it) — so routing auth through it would have collapsed every
   sticker onto the free floor permanently. The shipped code pins the operator's
   `fallbackVisionModel` explicitly to avoid that.
3. **`AttachmentMetadata.id` was already the snowflake-preferring cache key**, so
   the "write-once cache" needed zero new key machinery — `extractEmbedImages`
   was the precedent to mirror, not a new pipeline.

Also superseded: this doc's note that TASK-356 narrows to poll-edits only still
holds, but see TASK-359 — `SnapshotFormatter` has NO sticker awareness at all,
which is an older #1868 gap this work surfaced.

## Two grounded facts that shape the whole design

_Provenance: both were read directly out of the **installed discord.js 14.27.0**
(`typings/index.d.ts` for the edit-options interfaces, `src/util/Constants.js` for
the sticker format map, `src/structures/Sticker.js` for `get url()`), not inferred
from documentation. The PR's reviewer could not confirm them — its sandbox has no
`node_modules` — so this note exists to stop a future session re-doubting them.
They are pinned to that major: re-check if discord.js v15 lands, since fact 1 is
load-bearing for "no invalidation" and fact 2 for the fallback path._

**1. Asset images are IMMUTABLE per snowflake — the cache needs no invalidation.**
`GuildStickerEditOptions` is `{name, description, tags, reason}` and
`GuildEmojiEditOptions` is `{name, roles, reason}`; only the *create* options take
a `file`. Changing an emoji's or sticker's image requires delete + re-upload,
which mints a **new** snowflake. So a description keyed by snowflake is valid
forever: **write-once, no TTL, no pub/sub, no staleness question.** Per
`03-database.md`'s cache decision tree, the "does staleness cause incorrect
behavior?" branch is not merely answered but inapplicable — this is a plain
table, not the Redis+invalidation-service shape most caches here need. (Renames
don't matter: the description describes the image.)

**2. Lottie stickers cannot be rasterized — a name-only fallback is required
from day one.** `StickerFormatExtensionMap` maps format 3 (Lottie) to `.json`, so
`sticker.url` yields a vector-animation document, not an image. Formats: PNG(1)
and APNG(2) → `.png` (vision-ready; APNG gives a first frame), GIF(4) → `.gif`,
**Lottie(3) → no raster exists.** Discord's own default packs are heavily Lottie.
Convenient symmetry: those same official-pack stickers ship a real
Discord-authored `description` ("Blob having a party"), which #1868 already
renders — so the un-rasterizable slice is largely the slice that needs vision
least. Animated GIF/APNG assets get one frame described; acceptable, worth noting.

## Recommended shape

**Inject stickers as synthetic attachments; do not build a parallel describe
path.** A sticker has a URL and a derivable content type, and the existing
attachment → download → vision → describe → persist-onto-history-row chain
(`DownloadAttachmentsStep`, `MultimodalProcessor`, `VisionDescriptionWriter`)
already does every step. The only genuinely new component is the snowflake-keyed
lookup in front of the vision call. That is a far smaller surface than a
sticker-specific pipeline, and it inherits BYOK key routing, the vision-model
cascade, and failure handling for free.

Table sketch. Cardinality is small and bounded: Discord caps custom emoji and
stickers per guild (the exact ceilings are boost-tier-dependent and are Discord
product policy, so check them at build time rather than trusting a number
here) — the load-bearing point is only that the table grows with the number of
distinct assets ever *seen*, not with message volume, so it stays orders of
magnitude below anything needing pagination or pruning:

```
discord_asset_descriptions
  snowflake   String @id      // sticker or emoji ID
  kind        String          // 'sticker' | 'emoji'
  name        String          // for debugging/audit; NOT the cache key
  description String          // the vision output, reused verbatim
  createdAt   DateTime @default(now())
```

## Stickers vs. emoji — split them, and not for the reason it looks like

The cache makes **vision-call volume a non-issue** (warmup only, then a ~100%
hit rate on reused assets). So the stated worry — inflating vision calls — is
largely solved by the cache itself. The costs that actually remain are different
ones, and they argue for treating emoji differently:

1. **Prompt tokens, recurring on every turn.** A description is ~15–25 tokens.
   An emoji-dense message (10+ custom emoji, normal in some servers) adds
   150–250 tokens, and pays that cost again in **every history window the
   message appears in** — unlike the one-time vision call.
2. **Marginal signal is much lower for emoji.** Custom emoji names are usually
   already descriptive (`:blobcatthumbsup:`, `:pepehands:`), so a description
   adds little over the name. A sticker's name is frequently terse while the
   image *is* the message — a much better value-per-token ratio.

## Both open calls — DECIDED by council (2026-07-30, unanimous 4/4)

GLM 5.2 · Kimi K2.7-code · Qwen 3.7 Max asked in parallel, then **Kimi K3
re-run independently**: the agent had used a stale cached copy of
`/tzurot-council-mcp` and consulted K2.7-code when the skill had already
named K3 (since 2026-07-25). K3 was asked the same questions with an explicit
"give me your independent view, not a consensus-seeking one" instruction. It
**agreed on both**, so no split and no tiebreaker — and it supplied the two
strongest arguments on record, folded in below. The emoji answer **overruled
the agent's own recommendation** (which had been the emoji-dominant gate).

**1. Asset descriptions use the SYSTEM key, never a user's BYOK key.** All three
framed this identically and it's the framing that settles it: a description is
**infrastructure indexing, not a conversational turn.** A BYOK key exists to fund
that user's own generations; the first-sighter would instead be funding a global
cache row every other user and persona then reads for free. The objection is
principle and least-astonishment, not cost ("why was I charged for a sticker I
sent once?"). It's also the simpler build — no per-user key routing or
conditional billing branch. Interacts with `doc-43` (BYOK-first extraction
billing) but does not contradict it: extraction is work done *for that user*,
asset description is not.

**K3's stronger argument for the same conclusion — it is not about money.** The
description is a permanent shared artifact, so under "first-sighter pays" its
QUALITY becomes a lottery decided by whichever key happened to be in play at
first sight: a BYOK user on a weak vision model writes a worse permanent
description for every future user and persona. Instance-funded means
instance-*configured* — the owner picks the model that writes the permanent
record. That is a correctness argument, not a fairness one, and it is the one to
lead with. Two corollaries: option (c) ("system key only when the trigger is
BYOK") **logically collapses into (b)** — when the trigger is a system-key user
the system key is the only key in play, so every branch selects the same
outcome and the conditional is vestigial; and if a deployment ever lacks a
system key, **disable descriptions rather than charge first-sighters**, keeping
the "shared assets are instance-funded" rule intact. Abuse is bounded (one call
per asset ever); a daily cap is the fix if it ever becomes real — don't build it
now.

**2. Custom emoji are NEVER vision-described — name-only, permanently.** All
three chose (c) over the emoji-dominant gate (b), and rejected (b) on the same
two grounds: the marginal information is near-zero because the *name already
contains the semantic payload* a vision model would generate
(`:blobcatthumbsup:` → "a cartoon cat giving a thumbs up"), and — the argument
that changed the agent's mind — **(b) creates user-visible inconsistency**: the
same emoji gets understood differently depending on the surrounding text, which
is exactly the surprising behavior the heuristic was meant to avoid. Qwen named
the only case (b) would genuinely serve — a badly-named emoji like `:img_8492:`
used alone — and judged it too rare to build a pipeline branch for. Revisit only
if real logs show specific custom emoji are repeatedly ambiguous to the model.

**K3 sharpened why the marginal value is near-zero rather than merely small**,
with two arguments none of the other three made:

1. **Emoji names are under selection pressure to be descriptive.** The name IS
   the invocation syntax — emoji with untypable or unmemorable names don't get
   used. Discord culture has already done the labeling work; `:pepehands:` *is*
   the description.
2. **Where the name fails, vision fails too.** An opaque emoji's meaning
   (`:xanderhype:`) is *conventional* — a server in-joke — not visual. A vision
   call returns "cartoon man, sunglasses, mouth open": the pixels, not the
   meaning. So the residual value is a rare∩rare∩rare intersection: opaque name
   AND visually legible AND the distinction changes the reply.

It also named a mechanical problem with the gate that the token argument misses:
**the generation-timing fork has no good answer.** Describe eagerly on first
sight and you pay option (a)'s call volume for emoji that may never trip the
gate; describe lazily on gate-trip and you either block a turn on a vision call
or render the same message differently depending on cache warmth —
timing-dependent behavior in the prompt builder.

**And the reversal is asymmetric, which is why (c) is the safe start:** because
the cache is write-once and injection is a separate stage, (c) forecloses
nothing. Adopting (b) later is a prompt-builder change plus lazy backfill — no
schema change, no migration. Starting with (b) and ripping it out is the harder
direction.

**Consequence: the build shrinks substantially.** No emoji path, no
dominance heuristic, no `kind` discriminator needed on the table (stickers
only), and no key-selection logic. What remains is: inject stickers as
synthetic attachments, look up by snowflake, describe once on the system key,
fall back to name+Discord-description for Lottie.

## Related

- #1868 shipped the name-only rendering this would upgrade
  (`services/bot-client/src/utils/stickerPollDescriptions.ts`); its
  `[Stickers: name — description]` form is the natural place a vision
  description would substitute for the name.
- `TASK-356` — edit-path description refresh; the immutability finding above
  means a sticker's *image* description never needs refreshing, which narrows
  that task to poll-question edits only.
- `doc-26` message-actions design, `doc-54` diegetic Discord events — adjacent
  Discord-surface work.

## Revisit OPENED 2026-09-17 — the doc's own trigger fired (owner ruling pending)

The rule-out above carried its revisit clause: "only if real logs show specific custom emoji are repeatedly ambiguous to the model." Owner-supplied data point 2026-09-17 (screenshot + debug export `2aeb536e-ac3f-431d-9709-380fb12993a0`): `<a:SilvervaleSprays:1406074680338813041>` sent alone as the whole message. The model resolved it, but only because the previous turn's `spray_bottle_animated` had seeded the context (the thinking trace starts from "a different one this time (SilvervaleSprays vs spray_bottle_animated)"). From a cold start the name carries "Silvervale" plus a guessable verb and hides the object; the image shows the spray bottle. The owner's read: do not count on the seeding.

Two council arguments read weaker against this case than in the abstract: (1) "where the name fails, vision fails too" assumed opaque emoji carry CONVENTIONAL meaning; an action emoji is the opposite — the pixels carry exactly the payload the name half-hides; (2) the recurring-token objection was computed for inline expansion per occurrence per window — a per-prompt LEGEND of distinct emoji ids (one ≤8-word caption each, emitted once beside the chat log, inline markup untouched) costs ~a dozen tokens per distinct emoji per prompt and makes a spammed emoji cost its caption once. Two rulings carry over unchanged: descriptions are system-key funded (the permanent-artifact-quality argument), and the reversal is asymmetric.

Owner's own proposal the same day: a DB table of emoji descriptions keyed by emoji id, plus an image checksum for re-description. The table is this doc's unbuilt PR-2; the checksum is unnecessary per grounded fact 1 above (an image change mints a new snowflake), so the id is the write-once key.

**Proposed shape if the owner reverses**: build PR-2 (`discord_asset_descriptions`, also making sticker descriptions durable), describe custom emoji into it with a short caption on the system key, render as a per-prompt legend rather than inline, and read the prompt-token delta on Emily's channel from the `Generated response` line (TASK-996).

**REVERSED 2026-12-28** — the owner approved this shape: emoji captions into the write-once table with a per-prompt legend (privacy-policy wording approved the same day; the policy's Changes section names the release-notes channel for the announcement, lifted by the release carrying PR #3215). Built as PR #3213 (table) + PR #3215 (captions, legend, kind-aware validity), both merged 2027-01-01.
