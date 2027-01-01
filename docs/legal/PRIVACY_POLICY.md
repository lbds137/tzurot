# Tzurot Privacy Policy

**Status: In effect.**

_Last updated: 2027-01-01_

Tzurot is a Discord bot that lets you talk with AI characters. It is operated by an individual developer ("the operator", "we"). This policy explains what data the bot stores, why, where it goes, and what control you have over it. It is written to describe what the software actually does — nothing more.

## What we collect and store

**Account basics.** Your Discord user ID, username, timezone (if you set one), your notification preferences, and whether you have completed the 18+ verification (a yes/no flag with a timestamp — we never ask for or store your birthdate or identity documents).

**Messages.** The content of messages in conversations the bot participates in, kept so characters can hold a coherent conversation. This includes message text, attachments' AI-generated descriptions, channel and server IDs, and reply context. Please don't share sensitive personal information (health, financial, or identity details) in conversations — the bot never asks for it and does not need it.

**Server membership details.** For servers where you talk with characters, the bot keeps your last-observed role names, role color, and join date, used to describe conversation participants to the AI consistently between messages. These are deleted with your account.

**People nearby.** If you have never used the bot, speaking in a channel it can read does not give you an account, unless a character replies to you (in some channels a character replies to every message). Characters can still see your recent messages and display name there as part of the conversation, which is sent to the AI provider that writes the reply. Images you post there may be described by an AI model. Stickers and custom emoji used there may also be described by an AI model. The bot keeps these descriptions and reuses them in later replies; they are not linked to the person who used the sticker or emoji. Voice messages may be transcribed by our own voice engine or by the voice provider chosen by the person the character is replying to. Your messages can also appear in that person's diagnostic log for 7 days, and what the character remembers about the conversation may mention them. If you have an account but have not talked with a character in the conversation, characters get your messages, name and pronouns, but not your description, timezone or server details.

**User-installed voice transcription.** If you add Tzurot to your Discord account and use "Transcribe Voice Message" on someone's voice message (in a DM, group DM, or server), Discord sends the bot only that one message. In DMs, and in servers the bot hasn't been added to, it cannot read the rest of the conversation. The audio goes to our own voice engine, or to Mistral or ElevenLabs if you set up your own key with them. The transcript is posted in that conversation, where the others in it can see it, unless Discord limits it to you. We never save it to the database or write it to logs; a temporary copy is kept for up to an hour so the same clip isn't transcribed twice.

**Memories and facts.** The bot builds long-term memory for characters: conversation summaries and short factual statements extracted from what is said (for example, "this user's cat is named Miso"), stored with embeddings for retrieval. These are derived from your messages and are about you. Each conversation memory also keeps the character's reasoning text for that reply when the model produced one (which may paraphrase other messages from the conversation it was replying to), so it outlives the 30-day history sweep; it is never shown to the character, and you can read it in `/memory` and in your data export. What you tell a character in one place, such as a DM, can come up when you talk to the same character somewhere else, such as a server.

**Your creations.** Personas and characters you author, including their descriptions, avatar images, and voice-reference audio clips you upload for voice cloning. Avatar images are served from a public URL without authentication — Discord requires this for the bot to display them — so do not use an avatar image you would not want publicly reachable.

**API keys (BYOK).** If you connect your own AI-provider API key, it is encrypted at rest with AES-256-GCM (unique IV per encryption, authenticated tags) and used only to call that provider on your behalf. The operator can edit or regenerate a character's reply to you, for example to fix a mistake. This never uses your keys. It runs on the operator's own keys, so the conversation content needed for it is sent to the provider under the operator's account, and the new reply may come from a different model or voice than the original.

**Usage records.** Per-request logs of provider, model, and token counts — kept to prevent infrastructure abuse, including for users on their own keys. Each record also notes which character it was for; AI-generation records additionally note how long the request took and whether it ran on your own API key or on the free tier. No message content is in these records.

**Command telemetry.** One record per command you run: the command's name, whether it succeeded (and an error code if not), how long it took, the server and channel-kind (server/DM/thread) it ran in, and a few coarse technical tags (model family, provider, voice mode). No message content is ever in these records. Kept 12 months, included in your data export, and removed by account erasure.

**Feedback.** If you submit feedback via `/feedback`, the submission is stored and a copy is posted to a private channel the operator reads.

**Diagnostic logs.** For 7 days after each AI response, the bot keeps a "flight recorder" entry containing the full request context — your message, the assembled prompt (including character definition and retrieved memories), and the model's raw output — used to debug generation problems. You can view your own entries with `/inspect`; the operator can view all entries during that window. They are deleted automatically after 7 days.

## Retention

| Data                                                    | Kept for                                                                                                                                                                                                                    |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversation history                                    | 30 days (swept daily)                                                                                                                                                                                                       |
| Recent-days conversation digests                        | Rebuilt from the last 7 days of history and unused once 7 days old; a daily sweep erases one left unused for a day; deleted by `/history clear`, cleared and rebuilt by `/history purge`, erased with the persona/character |
| Descriptions of stickers and custom emoji               | Kept with no end date; not linked to any person                                                                                                                                                                             |
| Diagnostic logs                                         | 7 days (swept hourly)                                                                                                                                                                                                       |
| Data exports you request                                | 24 hours, then deleted                                                                                                                                                                                                      |
| Bot replies held for delivery                           | 24 hours after delivery; 7 days if never delivered (swept hourly); or when you delete your account                                                                                                                          |
| Memories                                                | Hidden the moment you forget them; a daily cleanup erases them for good about 30 days later, or sooner with their persona/character (see below)                                                                             |
| Extracted facts                                         | Hidden the moment you forget them; the row is kept so the bot does not learn the same fact again; erased with their persona/character (see below)                                                                           |
| Memories that failed to save                            | Retried for 7 days, and deleted once 30 days old                                                                                                                                                                            |
| Personas, characters, uploads                           | Until you delete them                                                                                                                                                                                                       |
| Feedback you submit                                     | Deleted once it is both 90 days old and reviewed by the operator — or when you delete your account                                                                                                                          |
| Release-DM delivery records                             | Deleted once 90 days old and settled (the record of your latest notification is kept until it's replaced or you delete it)                                                                                                  |
| Command telemetry                                       | 12 months (swept daily)                                                                                                                                                                                                     |
| Account basics, usage records                           | Until you delete your account (see "Your controls"), or until the inactivity rule below applies                                                                                                                             |
| Scrambled names and character IDs from deleted accounts | 90 days, then deleted by a daily cleanup                                                                                                                                                                                    |

### Inactive accounts

We are not a commercial service that keeps your data forever on the chance you
come back. If **you have not used the bot for at least 180 days**, your account
enters the retention process, and which path it takes depends on whether we can
still reach you:

- **If we can reach you**, we first send you a DM naming a concrete deletion
  date **at least 30 days away**. Using the bot once — any command or chat
  message — resets your inactivity clock entirely and cancels the deletion.
  The notice also points you at `/settings data export` (take a copy of
  your data) and `/settings data delete` (delete immediately instead of
  waiting). About a week before that date, if you still have not used the
  bot, we send one reminder DM restating the same deletion date; no other
  automated messages are sent. Only if the 30 days pass with no activity may
  your account and everything associated with it be erased.
- **If we cannot reach you** — you have closed DMs and share no server with
  the bot, so a notification cannot be delivered; or your Discord account no
  longer exists — your account may be erased without the notice, because there
  is no way to deliver one.

Inactivity alone never erases an account you actually used while you are
reachable: the notice and its grace period always come first. Any activity
resets your inactivity clock; a notification that successfully reaches you
resets the unreachability state.

One narrow exception to the notice: accounts with no sign of direct use. If
your row shows no trace of actually using the bot — no conversations with its
characters, no characters or personas you created, no keys or notification
settings you configured — it holds nothing you made, and it is removed without notice once
inactive. Such rows usually exist only because a character replied to you in a
channel, or because you spoke in a channel the bot could see back when that
alone created an account. There is nothing to export, and a deletion notice from
a bot you never really used would be noise, not information.

Erasure is complete — everything `/settings data delete` removes, this removes.
As with self-serve deletion, a character you created that **other users have
talked to** is transferred to a holding account instead of being deleted, so
other people's conversations and memories are not erased with it. Unlike
self-serve deletion, the inactivity rule leaves the character open to new
people and keeps a record of who created it so it can be returned if you come
back.

The same protection applies when you delete a character yourself, or delete your whole account with `/settings data delete`. If other people have conversations or memories with a character you made, it moves to the holding account and is closed to new people: only those who already have data with it can keep using it. Your own history, memories, settings, and aliases with it are deleted, and we don't keep your Discord ID on it. Characters nobody else has data with are deleted completely. If a shared character contains something private, edit it out before deleting, or ask the bot owner to remove it.

We keep a record that an erasure happened (your Discord ID, the date, and how
many rows were removed) so we can answer questions about it. That record
contains no message content, memories, or character definitions.

If you have been blocked from using the bot, the block and your Discord ID are
kept after your account is deleted, so that deleting an account does not lift a
block.

## Where your data goes (third parties)

Your conversation content is sent to AI providers to generate responses. Which provider depends on your configuration:

- **OpenRouter** — the primary AI provider (a router across many models). Receives the assembled conversation context (character definition, recent history, retrieved memories, your message, and any images) when it generates a response.
- **z.ai** — an alternative AI provider. Receives the same class of conversation context when it generates a response. Free-tier requests are served by OpenRouter or z.ai depending on operator configuration and available capacity at the time.
- **z.ai (memory summaries)** — memories may also be sent to z.ai asynchronously, after a conversation, to produce the short summaries the bot recalls instead of the full text. The same z.ai API terms apply.
- **Mistral / ElevenLabs** — optional voice providers, used only when someone connects their own key. Each can provide both transcription (receiving that person's voice messages and the audio files they attach, and voice messages from people nearby when a character replies to that person) and speech synthesis (receiving the character's response text), and both can receive your uploaded voice-reference audio for voice cloning.
- **PluralKit** — a separate Discord bot that some people use to post under other names; it replaces their message with a new post. If a message the bot stored disappears and PluralKit may have replaced it, the bot may ask PluralKit's public API about it, so the conversation and its memory can be kept. The bot sends only a Discord message ID: that of a post that could be the replacement or, if none is confirmed, that of the message that disappeared. If the answer isn't clear, it asks again about every hour. A message that turns out not to be replaced, or still has no answer after about a day, is forgotten along with its memory. PluralKit's answer also includes the Discord account that wrote the message and any details of their PluralKit profile that aren't private; the bot uses only the two message IDs and doesn't store or log the rest. This can happen whether or not you use PluralKit.
- **Self-hosted voice engine** — the default voice pipeline runs on our own infrastructure, not a third party: your voice messages and attached audio files are transcribed and response audio is synthesized there.
- **Railway** — hosts the bot's services and databases. All stored data described above lives there.

Each provider processes data under its own privacy policy. We attach no analytics, telemetry, or advertising services — none exist in the codebase.

We never sell your data.

## AI training

- **Tzurot does not train on your data.** No training or fine-tuning pipeline exists in the codebase; your messages, memories, and creations are used only to generate the responses you ask for.
- **Free tier (the operator's keys).** Requests served on the operator's OpenRouter account are restricted by its privacy settings: endpoints that may train on request data — paid or free — and endpoints that may publish prompts are all disallowed, so OpenRouter will not route your content to a provider that trains on it. Free-tier GLM requests served via z.ai are governed by z.ai's API terms, under which submitted content is not used to develop or improve their services absent explicit agreement (we have given none) and API content is not stored on their servers.
- **Bring-your-own-key.** By connecting your own API key you are expressly directing the bot to send conversation content to that provider under **your** account and its data-usage settings. Configuring those settings — for example, OpenRouter's "may train on request data" toggles — is your responsibility; we do not and cannot control them. Be aware that in shared channels, the conversation context sent through a configured key can include other participants' recent messages — if you bring a key, their words travel under your provider settings too, and if someone else brings one, yours may travel under theirs.

## Your controls

- **Memory**: browse, search, correct, and forget individual memories and facts (`/memory`); batch-delete or purge a character's memories. Forgetting removes a memory from use and from view **immediately**, and a daily cleanup erases it for good about 30 days later. A forgotten fact is hidden the same way, but its row is kept so the bot does not learn the same fact again. Both are hard-erased when you delete the associated persona or character, or when your account is erased (by you with `/settings data delete`, or under the inactivity rule above). A fact drawn from a forgotten memory is hidden along with it, and its row is kept too. Forgotten memories and facts are not in your data export. Deleting a character's reply in Discord also forgets the unpinned memory and facts that came from it; if the bot cannot tell which memory belongs to that reply, the memory stays and you can remove it with `/memory`. If a reply was split across several Discord messages, it and its memory stay until all parts of that reply are deleted. **Privacy modes** (`/memory mode`) apply to one character or all of them, for a set time or until you turn them off. In **Fresh**, replies don't use your memories, the recap of recent days or history from other channels, but the chat can still be remembered. In **Off the record**, replies can use what the character remembers, but the chat isn't saved to its long-term memory. **Incognito** does both. Summoning a character as **a stranger** works like Incognito for that one reply, and it isn't given your persona either. In all of these, the messages themselves still stay in the conversation history for up to 30 days. You can also forget recent memories afterwards; like any forgotten memory, they stop being used at once and are erased after about 30 days.
- **History**: clear your conversation history with a character everywhere — every channel and DM you share with it, not just the one you're in (`/history clear` — a soft reset, with undo).
- **Notifications**: release announcements are sent only to accounts that have actually used the bot (a real conversation, a connected key, or an explicit `/notifications` preference — never mere presence in a channel the bot can read), default to breaking-change releases only, and are opt-out (`/notifications disable`, or pick a level).
- **Keys**: remove a connected API key at any time (immediate hard delete).
- **Creations**: delete your personas (cascades to their conversation history, memories, and facts) and characters (characters nobody else has used are deleted outright; shared characters are kept on a holding account, closed to new people, while all of your own data with them is deleted).
- **Export everything**: export the data associated with your account in a portable format (`/settings data export`). Forgotten memories and facts, deleted messages and rerolled replies are not in the export. A deleted message or rerolled reply is erased by a daily cleanup at most about 30 days after it was deleted.
- **Delete everything**: permanently erase all data associated with your account, with an explicit confirmation step (`/settings data delete`). Facts any character recorded about you are erased wherever they are tagged with your username, a persona name, or a preferred name. With characters you have talked to, that includes facts from other people's conversations that mention you by name. The match is by name, so three limits apply: facts in another user's own memories stay if that user goes by the same name; a fact stored anywhere else about someone who shares your name may be removed along with yours, and facts about you may be removed the same way when someone who shares your name deletes their account; and a fact under a different label, like a nickname someone else coined (say "Ali" for "Alice") or a name you no longer use, may persist. Quotes of your messages that are stored with other people's conversations are removed: your name, your ID, the quoted text, and descriptions of quoted attachments. Your name, ID and origin details are also cleared from stored copies of messages other people forwarded from you, but the forwarded text itself stays. Where the bot can match a removed quote to someone else's memory, it cuts the quote out of that memory too. It can't do that for a memory the person pinned, a memory that was split up or summarized, or a quote whose copy in the conversation history is already gone (after about 30 days) or was saved without your ID. Other people's memories otherwise stay, including their own messages and the character's replies, which may mention or paraphrase you. Contact the operator (see "Contact") to have one of those removed, or to request removal of anything else without a self-serve path. For 90 days after you delete your account, we keep a scrambled (salted hash) copy of those names, along with the IDs of characters you talked to that still exist, but not your account ID. This stops erased facts from coming back when someone else's older conversation is processed after you leave. During that time, someone with access to our database could check a guessed name against it. After 90 days it is deleted, so an older conversation processed later than that could still bring a fact back.

## Age requirement

Tzurot is for adults. Chatting with characters requires confirming you are 18 or older (verification is automatic in Discord age-restricted channels). Do not use the bot if you are under 18.

## Security

Secrets (API keys, credentials) are encrypted at rest as described above. Service-to-service traffic is authenticated. Access to production data is limited to the operator. No system is perfectly secure; use the incognito and memory controls for anything you'd rather not have stored.

## Changes

Material changes to this policy will be announced through the bot's release-notes channel (the same opt-out DM system described above) and reflected in the "last updated" date.

## Contact

Questions or data requests: use the `/feedback` command in Discord, or open an issue at [github.com/lbds137/tzurot/issues](https://github.com/lbds137/tzurot/issues). If you have already deleted your account (or can't use Discord), GitHub issues is the right channel — erasure requests are honored there too.
