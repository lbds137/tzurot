# Getting Started

Tzurot lets you talk to customizable AI characters in Discord — each with its
own personality, voice, and long-term memory. This guide covers your first
conversation through to making the bot your own. For the complete command
list, see the [command reference](https://tzurot.org/docs/commands) — and in
Discord itself, `/help getting-started` shows a condensed version of this
guide.

> Tzurot is for adults: chatting with characters requires confirming you are
> 18 or older. Everything below assumes the bot is in a server with you.

## Your first conversation

Characters respond when you talk to them:

- **@mention a character by name** anywhere the bot can see, and it replies in
  character. Replying to one of its messages continues the conversation.
- **Browse who's available** with `/character browse`.
- **Dedicated channels**: a moderator can run `/channel activate` to make a
  character respond to messages in a channel, no mention needed
  (`/channel deactivate` turns it off). If several messages arrive while it
  is still replying, it answers once, to the newest; the others stay in the
  conversation.

Multiple characters can share a channel and weigh in on the same
conversation.

## What characters can see

Beyond your text, a character takes in what you share alongside it:

- **Images** — attached, pasted, or pulled from a link preview — are described
  and folded into the conversation, so a character can react to a picture and
  still remember it later.
- **Stickers and custom emoji** are described the same way, so a character
  responds to what a sticker or custom emoji actually depicts rather than just
  its name. Discord's own animated sticker packs are the exception: those have
  no still image to look at, so their name and Discord's own description are
  used instead.
- **Voice messages** are transcribed — see [Voice](#voice).

A sticker or an image on its own is enough; you don't need to add text.

## Make your own character

- `/character create` starts a new character; `/character edit` opens its
  dashboard, and `/character avatar set` sets its face.
- `/chat` talks to a character directly from any channel (`/random` picks
  one for you).
- Coming from elsewhere? `/character import` accepts a JSON export (it asks
  first if that would replace one of your characters), while
  `/character export` and `/character template` get you portable JSON back out.

## Tell characters who _you_ are

A **persona** is how characters see you — your name and whatever you want
them to know about you. `/persona edit` fills yours out, `/persona create`
makes alternates, and `/persona override set` presents a different persona to
a specific character.

## Make it yours

- `/character overrides` tunes one character for you: memory, context &
  display, and whether it replies with voice (or `/voice replies` for just
  that last part).
- `/settings defaults edit` sets the same behaviours across every character.
- `/voice view` shows a character's voice settings — reply mode, the TTS and
  transcription providers in use — and where each value comes from.

## Memory

Characters remember what matters across conversations, and the memory is
yours to inspect:

- `/memory browse` and `/memory search` show what a character remembers;
  `/memory facts` shows the specific facts it has learned about you —
  searchable by text — and lets you correct them.
- `/memory delete` and `/memory purge` remove memories outright. If more than
  one of your personas has memories, purge asks which one to clear, or all of
  them.
- **What you share**: text you quote with `>` and messages you forward are kept
  as something you shared, marked as not being your own words. A lyric you
  quote shouldn't be taken as how you feel.
- **Editing your messages**: if you edit a message in Discord, the character's
  conversation history, memories, facts, and recaps update to match.
- **Privacy modes** (`/memory mode`) choose how a character uses and saves
  memories for one character or all characters: **Normal** remembers you and
  this chat; **Fresh** starts from a blank slate while still remembering the
  chat; **Off the record** still uses what it remembers without keeping the
  chat; and **Incognito** starts from a blank slate and keeps nothing (with
  `/memory incognito forget` for retroactively deleting recent memories).
  When a timed mode runs out, the character's next reply says so.
- `/history clear` resets the recent conversation with a character everywhere
  — every channel and DM, not just the one you're in (with undo).

## Voice

- **Talk to characters**: send a Discord voice message, attach an audio
  file, or quote or forward one, and it gets transcribed and answered like
  text.
- **Transcribe any voice message**: add Tzurot to your Discord account and
  right-click a voice message → **Apps → Transcribe Voice Message** (works in
  DMs, group DMs, and servers).
- **Hear them back**: characters can reply with speech. `/character voice set`
  enrolls a cloned voice for a character from reference audio; `/voice replies`
  chooses when a character replies with voice (note: the character's creator
  also has to enable voice for it — `/voice view` shows whether it is; and if a
  rapid burst combines a voice message followed by text, the newest text message
  decides the reply, so "Only when you send voice" replies in text);
  `/voice` configures which text-to-speech and transcription providers are
  used and manages your cloned-voice library.
- Voice runs on self-hosted infrastructure by default — no key needed — or
  through Mistral / ElevenLabs with your own key.

## Models and keys

Out of the box you're on the **free tier**: a free AI model and self-hosted
voice, no setup. When you want more:

- `/settings apikey set` connects your own provider key (BYOK) — your usage,
  your account, access to 400+ models.
- `/models browse` shows what's available; `/preset create` builds reusable
  model + parameter presets, and `/preset override set` applies them
  per-character.

## Your data

- `/settings data export` packages the data in your account into a ZIP, except
  what you have forgotten or deleted (link lives 24 hours).
- `/settings data delete` permanently erases your account after a typed
  confirmation.
- `/notifications` controls release-notes DMs — they only ever go to people
  who have actually used the bot, and default to breaking-change releases
  only.
- The [privacy policy](https://tzurot.org/privacy) says exactly what is
  stored, for how long, and where it goes.

## Questions or problems

`/feedback` goes straight to the developer, and
[GitHub issues](https://github.com/lbds137/tzurot/issues) work too — the
whole project is open source.
