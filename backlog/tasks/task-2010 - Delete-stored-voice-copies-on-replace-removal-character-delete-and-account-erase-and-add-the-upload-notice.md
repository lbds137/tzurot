---
id: TASK-2010
title: >-
  Delete stored voice copies on replace, removal, character delete and account
  erase, and add the upload notice
status: To Do
assignee:
  - tzurot
created_date: '2026-12-28T10:23:20Z'
updated_date: '2026-12-28T15:54:28Z'
labels:
  - area:api-gateway
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1968000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1823 stops an old voice copy from being used, but copies stay on the voice engine and in provider accounts.

What: (1) a delete endpoint in services/voice-engine/server.py that removes one voice key or every key of a slug, from memory and from the voices directory (the Dockerfile prepares it for a volume mount, so files can outlive a redeploy); (2) call it after a sample is replaced or removed, and when a character is deleted, as a background job and never inside the save request, because the engine cold-starts in about a minute; tolerate an engine that lacks the endpoint; (3) account erase deletes the bot-made voices at ElevenLabs and Mistral: read the keys before the transaction, delete after it commits (a retention erase can roll back), and keep the result out of offDbOk because the retry sweep has no key left; reuse the calls in services/api-gateway/src/routes/user/voices.ts; (4) a line in the /character voice set reply saying to upload only a voice you have the right to use, wording approved by the owner first.

Leftovers to cover: a replacement also leaves the earlier `<slug>_<version>` registration on the engine, and copies made before PR #3163 are keyed by the bare `<slug>`. Deleting every key of a slug must remove both, except the version now in use.

Fold in: (a) an m4a sample registers with the engine but `_VOICE_FILE_EXTENSIONS` lacks `.m4a`, so once it leaves memory a TTS request gets a 404 while the file is still on disk (reproduced 2026-12-28 with a mocked model, wav as control; by code reading, the worker registers it again when its 30-minute registration cache runs out; add the extension and a test); (b) PR #3163 review: share the version pattern from `ttsVoiceKey.ts` with the worker schema in `voiceReferenceHelper.ts`, and make the "delete before clone" order test in `ElevenLabsVoiceService.test.ts` cover every delete.

Acceptance: tests show the engine file and memory entry gone after each of the four events, an erase deletes provider voices only after commit and still succeeds when a provider fails, and the approved wording is shown.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: owner-ruling
created: 2026-12-28T13:19:25Z

---

Owner rulings 2026-12-28: (1) no upload notice line. The Terms already say people are responsible for the voice audio they upload, so that part of this task is dropped and its acceptance clause no longer applies. (2) At erase, delete the voices the bot made in the user own ElevenLabs or Mistral account, for self-serve deletions and inactivity removals alike, and say so in the reply when some could not be removed. (3) The one-time re-clone per character after the next release is fine; it needs one line in the release notes.

---

author: tzurot
created: 2026-12-28T14:42:19Z

---

Part B is PR 3167; its review passed with six lows. One needs an answer in part D: on a self-serve account deletion a failed enqueue of the voice cleanup is only logged, because only retention purges have an audit row for the reconciliation sweep to retry, so those voice files would stay on the voice engine.

---

author: tzurot
created: 2026-12-28T15:54:27Z

---

Part D merged 2026-12-28 as PR 3169: the erase deletes the tzurot- voices in the user own ElevenLabs or Mistral account, for self-serve deletions and inactivity removals, and the self-serve reply says so when some could not be removed. The failed-enqueue question from PR 3167 is answered there with two more tries. Remaining: one dev run of the voice cleanup against a deployed engine, watching the file and the memory entry go. The release-note line about re-cloning is in planning/now.md under Deploy notes.

---
<!-- COMMENTS:END -->
