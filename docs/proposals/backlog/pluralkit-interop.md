# PluralKit Interop — Design

> **Status**: ACCEPTED 2026-07-05, REVISED 2026-12-23 (one fresh design review against the code, a live test on dev, and three owner decisions; what changed is in §7). Not built yet.
> **Theme**: `user-requested-features.md` (`doc-26`) (owner request 2026-07-05: system import/sync + stable identity + proxied-message pairing) · Sibling artifact: [`message-actions.md`](message-actions.md)
> **Comes first**: TASK-1858 (a proxied message and its memory must survive) and TASK-1800. They build the PluralKit client and the moved-or-deleted check this design reuses.

## 1. Today's reality

**The original triggers, the copy does not.** When a PluralKit user writes to a character, the bot sees the original message and answers it. PluralKit then deletes the original and posts a copy through a webhook; `BotMessageFilter` drops that copy, so there is no second reply. The turn runs as the account's own persona, not the member's.

What is missing:

- **The stored message does not survive.** The row holds the original's id. The next turn's sync sees that id gone and forgets the row and its memory (confirmed live on dev, 2026-12-23; TASK-1858).
- **The member's identity.** The character does not learn which member spoke.
- **Clean text.** The original probably still carries its proxy tags when it triggers (inferred, not checked).

In extended context, copies appear as `role: user` with only a display name. They are left out of participants. `isProxyMessage` is dormant: it is read down to `PromptBuilder`, and nothing sets it. The only live PluralKit code is reply classification through `KNOWN_PROXY_APP_IDS`, which also holds TupperBox.

**PluralKit API** (public docs read 2026-12-23; the message lookups also tried live):

- `GET /messages/{id}` accepts the copy's id or the original's. The original's id works for 30 minutes only: live, both worked about a minute after sending, and at 31 minutes the copy still answered while the original gave a 404.
- It returns `id`, `original`, `sender` (the real Discord account), and nullable `system` and `member`.
- Limits: message lookups 10/s, other reads 10/s, writes 3/s, with `X-RateLimit-*` headers. A User-Agent is required.
- A member's `uuid` is stable for life. The short id can change and be reused, so never key on it.
- A system can be addressed by a linked Discord account id. Private fields arrive as null; a private member list answers 403.
- Not stated in the docs: how long copies stay known, and whether limits are per address or per token.

## 2. Decisions

### D1. Identity model

Two tables. Ids come from the deterministic generators, as for every model in `prisma/schema.prisma`; columns get the usual `@map` and `@db.Uuid`.

- **`PkSystemLink`**, one row per linked account: the user (internal id), the system uuid, the link time. Without it, `link`, `status` and `unlink` have nothing to act on when no member was imported.
- **`PkMemberPersonaMapping`**, one row per imported member: member uuid, persona, link, and the synced fields the sync screen and the name match need: name, display name, pronouns, a digest of the description, and the time of the last sync.

Rules:

- Store the mapped fields only, never the member JSON. A private field fetched with a token must not reach the database, the dev/prod sync or an export.
- A member's identity is used only when the lookup's `sender` is the account that owns the persona. Two accounts can share a system; the second must never land on the first one's persona.
- Personas are unique per owner and name. An import that collides asks: use the existing persona, or pick another name.
- Personas stay ordinary: editable, usable without PluralKit, owned by the linking user. The webhook never gets a user row.
- Both tables are registered for sync (with their deletion records), account export, account deletion and the turn-store table.

### D2. Link, import, sync

`/pluralkit link` finds the system by the invoker's own Discord account and shows the current state in its reply. A private system asks for a `pk;token`, **used for that one call and never stored**. Before a token's data is trusted, its system uuid is compared with the one found by the invoker's account; that a token alone proves ownership is unverified. Co-ownership across a system's accounts is deferred until a system asks.

`/pluralkit import` lists the members and the user picks which become personas. `display_name ?? name` becomes the persona name, `description` the first content, `pronouns` the pronouns. Avatars are not imported; personas have none.

`/pluralkit sync` fetches again, compares by uuid, and confirms before applying. PluralKit owns the name and pronouns. Persona content is seeded once and never overwritten on its own: a changed description is shown and asks for a yes. A member that is gone asks: unlink or keep.

`/pluralkit status` shows the link and the imported members. `/pluralkit unlink` removes the link and mappings and keeps the personas.

### D3. When the bot may ask PluralKit

The bot cannot know who is behind a proxied message without asking. Owner decision, 2026-12-23:

| Situation | Who | Lookup | What is kept |
| --- | --- | --- | --- |
| A message to a character vanished, and a PluralKit post followed it | anyone | yes, to connect original and copy | not linked: the copy's id only, the rest discarded. Linked: also the member, for that turn |
| Background chatter | only when the shown name matches an imported member | yes, to confirm | the member's identity if mapped; otherwise discarded |
| Anything else, a plain deletion included | nobody | no | nothing |

Two people can share a name, so a stranger's message is sometimes looked up in the second row, and the answer is discarded. Every failure (timeout, 429, error) falls back to today's behaviour. PluralKit is never needed for a reply to go out.

### D4. The member on a triggering turn

This replaces the July plan of holding a tagged message for about 2 seconds. The bot already waits 2.5 seconds and fetches the trigger again before every reply (`EMBED_PROCESSING_DELAY`, `refetchMessage` in `MessageReferenceExtractor.ts`); today a vanished trigger is ignored there.

- Trigger still there: carry on as today. No message is lost when PluralKit is down or a tag does not match.
- Trigger gone and a PluralKit post followed: look up by the original's id, which is fresh. Keep the copy's id as the message id.
- The sender is linked and the member is mapped: the turn runs as that member's persona, with the copy's text.
- Not linked or not mapped: the turn runs as the account's persona, as today.

This needs no stored proxy tags, adds no waiting, and works with autoproxy. No duplicate guard is needed, because the copy cannot trigger. The persona is chosen **before the row is stored**: the history merge prefers stored rows over live messages, so an identity found later would lose to the stored one.

To settle when specced: whether every path stores the row after the re-check, what the reply attaches to once the original is gone, and several characters on one message.

### D5. Background chatter

1. A webhook post by PluralKit's own application id. Not `KNOWN_PROXY_APP_IDS`, which includes TupperBox.
2. The shown name matches an imported member's name or display name, with a system tag after it ignored. Server nicknames that match nothing are missed; accepted by the owner.
3. Look up the copy, check `sender`, then give the live message the member's persona.

It plugs in beside `recoverRelayEchoIdentities` in `ContextAssembler.ts`, before the block filter that follows it. That makes a linked person's BLOCK apply to their copies too. The live context sent to the worker carries no application id today, so it needs one. Lookups are shared by three services: one client in a shared package, and a Redis cache or none, never an in-process one.

Background chatter creates no memories. Memories are stored only for the turn that triggered.

### D6. Privacy modes

| Setting off | Effect here |
| --- | --- |
| `knowsYou` | no member persona and no member name; the lookup still connects the ids |
| `leavesTrace` | nothing remembered from the turn, as for any other message |
| `usesPast` | no change here; the turn reads no past whichever persona it runs as |

### D7. What stays out

Groups, switches and fronting · TupperBox (deferred by the owner 2026-12-23, very low priority) · avatars · co-ownership · writing anything to PluralKit, ever.

**Known gap:** someone who is blocked and never linked is not recognised behind a proxied copy in background context (inferred from `DiscordChannelFetcher.ts`, which checks the author's id). Closing it would need a lookup for every proxied message, which D3 rules out.

## 3. Command surface

`/pluralkit link | import | sync | unlink | status`, all five in the first release (owner decision, 2026-12-23). All replies are ephemeral: a select list for import, a confirmation for sync, a destructive confirmation for unlink.

## 4. Phasing

| Phase | Contents | Value |
| --- | --- | --- |
| **0: TASK-1858 (shipped, PR 3070), TASK-1800 (draft PR 3074)** | shared PluralKit client; one moved-or-deleted check — the history-sync half shipped in PR 3070 (2026-12-24), the live-deletion half is TASK-1800; ids kept as `[copy, original]` | A proxied message and its memory survive |
| **1: link, import, sync** | the five commands, both tables | Personas match the system |
| **2: the member on a triggering turn** | D4 | The character knows which member is talking to it |
| **3: background chatter** | D5 | Characters know who else is speaking |

The July order had background chatter second. It moved last because the stored identity wins for every message that triggered, so chatter alone would leave the main case wrong. Whether phase 3 is built is decided after phase 2.

Phase 0 must not store the sender, member or system, change a persona, let copies past `BotMessageFilter`, match names, or silently replace stored text.

## 5. Interactions with accepted designs

Prompt assembly: paired messages are attributed user-role speakers. Memory: a mapped member is a persona, so persona scoping applies unchanged. TASK-1925 ("deleted while held is not answered") must use the moved-or-deleted check, or it would drop every proxied message that was held.

## 6. Owner calls

| # | Call | Resolution |
| --- | --- | --- |
| 1 | When to look up | **Decided 2026-12-23**: the table in D3. The July rule (name match only) stays for background chatter and is widened for vanished messages |
| 2 | Sync conflict | PluralKit owns name and pronouns; content is seeded once, then asks. **Confirmed 2026-07-05** |
| 3 | Phase order | Import first. The member on a triggering turn comes before background chatter (2026-12-23, from the review) |
| 4 | Trigger handling | **Changed 2026-12-23**: the existing re-check replaces the 2-second hold confirmed in July |
| 5 | Tokens | Never stored. **Confirmed 2026-07-05** |
| 6 | First release | All five commands. **Decided 2026-12-23** |

## 7. What the December revision corrected

- "Proxied messages cannot trigger characters" was wrong: the original triggers. The hold and the duplicate guard rested on it and are gone.
- Pairing in context alone would not have fixed the speaker of a message that triggered, because the stored row wins the merge.
- "Memories accrue by construction" was wrong for background chatter.
- The July table used random ids, stored a Discord id where the codebase uses internal ones, and had no row for the link itself.
- The privacy modes did not exist in July; D6 is new.

The July review by three outside models is in this file's git history. Its lasting results: import before pairing, tokens never stored, content seeded once, and PluralKit never needed for a reply.
