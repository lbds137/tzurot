---
id: TASK-2010
title: >-
  Delete stored voice copies on replace, removal, character delete and account
  erase, and add the upload notice
status: Done
assignee: []
created_date: '2026-12-28T10:23:20Z'
updated_date: '2026-12-29T20:14:46Z'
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

author: tzurot
created: 2026-12-29T20:14:46Z

---

DEV voice-cleanup check passed 2026-12-29 against deployed dev api-gateway, ai-worker, voice-engine, and dev Redis using throwaway character tmp-voice-cleanup-2010 (deleted afterward) and a 2s synthetic WAV clip (keyless synthetic payer -> self-hosted only, no provider calls).

Verification method note: direct container SSH is blocked by the command guard, so memory and disk absence were confirmed via subsequent VoiceCleanup runs returning deleted=0 (server.py delete_voice checks both voice_cache and voices_dir stems).

Exact dev log lines:
- voice-engine: 2026-12-29T20:11:23.735966428Z [INFO] Voice registered successfully logger="voice-engine" voice_id="tmp-voice-cleanup-2010_d7ac4a2f"
- voice-engine: 2026-12-29T20:11:23.735977338Z [INFO] Generated TTS audio logger="voice-engine" voice_id="tmp-voice-cleanup-2010_d7ac4a2f" chars=35 wav_bytes=80684
- ai-worker: 2026-12-29T20:12:21.879269912Z [INFO] Voice cleanup completed time=1798575136434 pid=1 hostname="66c56ab55770" name="VoiceCleanupJob" jobId="voice-cleanup-4e6d4291-2ab5-42b2-bf43-66bfc44674fa" slugCount=1
- ai-worker: 2026-12-29T20:12:21.879904634Z [INFO] Evicted cache entry time=1798575136433 pid=1 hostname="66c56ab55770" name="TTLCache" key="tmp-voice-cleanup-2010_d7ac4a2f"
- voice-engine: 2026-12-29T20:12:23.738288207Z [INFO] Voice deleted logger="voice-engine" slug="tmp-voice-cleanup-2010" deleted=1
- ai-worker: 2026-12-29T20:12:21.880622504Z [INFO] Voice cleanup completed time=1798575140139 pid=1 hostname="66c56ab55770" name="VoiceCleanupJob" jobId="voice-cleanup-79d39ca7-94d3-4ce5-ac9c-9c2d734fef93" slugCount=1
- voice-engine: 2026-12-29T20:12:23.738301281Z [INFO] Voice deleted logger="voice-engine" slug="tmp-voice-cleanup-2010" deleted=0
- ai-worker: 2026-12-29T20:13:51.865679045Z [INFO] Voice cleanup completed time=1798575230778 pid=1 hostname="66c56ab55770" name="VoiceCleanupJob" jobId="voice-cleanup-f22a529b-4c37-41ce-a0a1-52aa755eb5b2" slugCount=1
- voice-engine: 2026-12-29T20:13:53.745971566Z [INFO] Voice deleted logger="voice-engine" slug="tmp-voice-cleanup-2010" deleted=0

Temporary Redis audio key (tts-audio:tts-regenerate-e9657dc7-8982-4d01-bfb0-7808338e4b7d) and completed TtsRegenerate job removed; throwaway character tmp-voice-cleanup-2010 deleted via dev gateway. Release cut still awaits owner approval.

---
<!-- COMMENTS:END -->
