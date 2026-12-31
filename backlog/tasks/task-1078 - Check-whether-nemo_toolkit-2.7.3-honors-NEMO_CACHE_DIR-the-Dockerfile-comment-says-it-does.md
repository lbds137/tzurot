---
id: TASK-1078
title: >-
  Check whether nemo_toolkit 2.7.3 honors NEMO_CACHE_DIR; the Dockerfile comment
  says it does
status: To Do
assignee: []
created_date: '2026-09-24 13:20'
updated_date: '2026-12-31 17:01'
labels:
  - 'area:voice'
  - 'size:S'
  - 'state:ready'
dependencies: []
priority: low
ordinal: 1071000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the Dockerfile CMD comment (services/voice-engine/Dockerfile, grep NEMO_CACHE_DIR) says NEMO_CACHE_DIR covers NeMo's extraction cache and is honored by nemo_toolkit 2.x, so a Railway volume keeps Parakeet's extracted model across redeploys and serverless wakes. Runtime observation (TASK-1070 local image run, 2026-09-24, nemo-toolkit 2.7.3 on Python 3.13): with NEMO_CACHE_DIR=/cache/nemo and HF_HOME=/cache/huggingface on a mounted volume, Parakeet loaded and only huggingface/ filled; /cache/nemo was never created. One local run, so not conclusive: the extraction may go to a temp dir, or 2.7.3 may skip extraction when loading through the HF hub.
Fix shape: in the built image, load Parakeet with NEMO_CACHE_DIR set and trace where the .nemo archive extracts (strace or a NeMo debug log, or read the 2.7.3 restore path). Then either point the cache at the directory NeMo really uses, or correct the comment. If extraction repeats on every cold start, measure its cost on a dev wake.
Acceptance: the Dockerfile comment states what 2.7.3 actually does, backed by the observation, and a dev cold start does not re-extract if a volume path can prevent it.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-09-27 disk cleanup (Deck management): ~/.cache/tzurot-voice-smoke/huggingface (2.6 GB: Parakeet + Pocket TTS models from the TASK-1070 local image run) is KEPT for this task's local image run. When this task closes, delete that directory with the owner's okay (not a safe-clean cache).
2026-12-31 (voice-lab source-read + measurement; end-to-end proof deferred to the dev voice engine by owner ruling): 2.7.3 restores Parakeet through the single-file HF branch (common.py `_get_hf_hub_pretrained_model_info` -> `ModelPT.restore_from` -> `SaveRestoreConnector.load_config_and_state_dict`, save_restore_connector.py:96-200). The extraction target is a fresh `tempfile.TemporaryDirectory()` per load, unpacked via `_unpack_nemo_file`, deleted after; `NEMO_CACHE_DIR` (constants.py / `resolve_cache_dir`, data_utils.py:42) is consulted only on the whole-repo HF branch (common.py:999), never on this one — so the Dockerfile CMD comment's "NEMO_CACHE_DIR covers NeMo's extraction cache" does not hold for Parakeet. The comment correction itself is part of this task's remaining fix (not yet done).
Lab measurement (nemo_toolkit 2.7.3, torch 2.15.0+cpu, python 3.13.15, one lab machine — not Railway): import nemo.collections.asr 8.3-13.5 s warm / 29.0 s cold; unpack of the 2,509 MB .nemo 27.45 s; torch.load of model_weights.ckpt (725 tensors) 4.78 s at 3.1 GB peak RSS; full from_pretrained peak >7 GB (kernel-killed at a 6G+1G cap) — no full NeMo load on that machine; the end-to-end proof runs on the dev voice engine.
Fallback fix if NeMo stays (decision rides on the parakeet.cpp comparison): NeMo 2.7.3's native pre-extracted branch — set `SaveRestoreConnector.model_extracted_dir` and restore from the dir (modelPT.py:489-492; save_restore_connector.py:142-158 skips the unpack). Extract once into the volume cache behind a model+version marker, then always restore from the dir; saving = the unpack cost, whose Railway number needs a dev measurement (container disk speed + volume reads). Checklist for implementing it: extracted-dir layout (archive members carry a random save-side prefix), first-boot unpack path, transcribe proof.
Pins: requirements.txt's `librosa>=0.11,<0.12` is load-bearing — an unpinned resolve today picks librosa 1.1.0 -> numba 0.63.0b1 (declares numpy>=1.22, no ceiling) -> `np.row_stack` AttributeError in NeMo's featurizer init on numpy 2.6.0 (uploaded 2026-12-28). Do not drop or widen that pin without re-testing the image build. The prod image's actual `pip freeze` is unverified (layer caching may predate recent releases); worth one freeze check in the dev image under this task.
2026-12-31: the 2026-09-27 KEPT cache (~/.cache/tzurot-voice-smoke/huggingface) is already gone from disk (checked 2026-12-31) — nothing left to delete under that note.

Open question (Deck 12-31, from the parakeet.cpp seam measurements): NeMo's fixed 60 s windows + 2 s overlap has the same fixed cuts as the old cpp splitting, and whether NeMo also stops writing early before a cut is NOT tested — one such early stop made the cpp path drop a whole sentence at a seam. The parakeet.cpp backend PR (dispatch spec docs/local/dispatch/task-1078-parakeet-spec.md) ports pause-based cuts for the cpp path only; NeMo's chunking behavior is deliberately untouched there. If NeMo stays the default, test its seams for the same early-stop shape and consider porting the pause-cut splitter to it.

2026-12-31 (PR #3201 opened: parakeet.cpp as the opt-in second STT backend): known edges recorded there and here — (a) a request cancelled mid-piece releases `_parakeet_cpp_lock` while the CLI child finishes (bounded at one piece, ~≤14 s, self-resolving; fix shape = cancel-aware child handling if it ever bites); (b) enabling in a container needs the module, binary and model in the image (the Dockerfile copies only requirements.txt + server.py), which is the separate enable step; the NEMO_CACHE_DIR comment correction above remains part of that step.

2026-12-31 (PR #3201 merged 2d0e3f3e by automerge on review PASS; claude-review 7 Lows, all dispositioned — six carried in docs/local/next-pr-lows.md § #3201, finding 7 below): corrections and follow-ups —
(a) CORRECTION to the cancellation edge above (reviewer finding 2): the real bound is the per-piece CLI timeout, `CLI_TIMEOUT_SEC` = 120 s (parakeet_backend.py:44) — the ~14 s figure was a measured typical, not the bound. During that window a second request can start a second child (~2.9 GB two-child peak); the fix shape is decided with (b) below.
(b) Lock granularity (reviewer finding 1) — DECIDED 12-31, async-boundary second opinion (Fable advisor, one dispatch; code + finding handed neutral): per piece with release tied to child exit. The lock is held exactly while a CLI child is alive: acquire per piece, `add_done_callback` releases, `await asyncio.shield(fut)` so cancel unwinds at once but the lock outlives the orphan child until it exits. Fixes head-of-line blocking and the cancel-orphan overlap in one shape; invariant goes in a comment; tests: alternation under two concurrent requests + no two children after a mid-piece cancel. Watch item at enable (existing log timestamps suffice): if the caller STT deadline sits between one and two long jobs' duration AND long uploads overlap often, per-request wins instead. Stronger killable-child variant (Popen/create_subprocess_exec, kill on cancel) noted as a separate future item, not in the fold.
(c) Finding 7, deploy-time observation: NeMo's import moved into lifespan, so anything NeMo logs DURING the import reaches raw stderr before the post-import logger sweep. On the first post-merge nemo-mode deploy (dev environment), check the startup logs for a raw-stderr NeMo batch; report to Deck.
(d) Enable step filed as TASK-2028 (image gains module + pinned v0.6.1 binary sha256 273d9a46… + v3 q8_0 model sha256 4d69a4a6…, ~901 MB measured artifact growth, default stays nemo, carried lows folded, image sizes + licences in the PR body).
(e) Cold-start watch (PR #3203 round-1 review finding 5): with the artifacts baked into the image there is no boot-time download, but cpp mode pays a validate_config sha256 re-hash of the ~897 MB model at startup and llama.cpp's model load on the first request. When the backend is switched on (dev test bot, Deck + Lila), read the first-request latency and the startup hash cost from the dev logs once and record the numbers here.
(f) Item (c) CLOSED 12-31 (checked on the first post-#3203 nemo deploy, boot 20:26-20:27 UTC, and the identical 17:32Z pre-#3203 boot): NeMo's import DOES hit raw stderr before the logger sweep — a megatron_init warning ("num_microbatches_calculator not found, using Apex version"), an nv_one_logger WARN, bare nemo_logger lines, and "No conditional node support for Cuda / Reason: CUDA is not available" twice. Content benign, cosmetic; no pino timestamps on those lines. No code change filed unless the noise bothers log consumers. Nemo-mode boot baseline for (e): first NeMo import line to "Voice Engine ready" ≈ 69 s (20:26:00 → 20:27:09, dev container).

(g) 2026-12-31 (PR #3204 merge deploy d2ffab98, dev voice-engine, STT_BACKEND=parakeet-cpp): the pocket-tts 4.x boot path is verified at runtime — two boots (21:24:30-37 and 21:51:40-43 UTC): parakeet.cpp ready with the model sha256 verified (boot 1: ~0.75 s after process start; boot 2's timestamps too coarse to resolve), then "Loading Kyutai Pocket TTS" → "Pocket TTS loaded sample_rate=24000" in 6.1 s / 3.3 s, "Voice Engine ready" ~7 s after process start. No 401 or download error: the gated english_2026-10 load under dev's HF_TOKEN works. That disposes the boot-path risk from the 4.x migration; synthesis quality stays with Lila's test-bot hearing (PR #3204 card clause). For (e): the startup hash number above is recorded, but first-request latency is still unobserved — no request reached the container (dev serverless scaled to zero; a private-domain fetch from api-gateway fails while asleep: DNS resolves, no listener — serverless wake needs public traffic, which dev voice-engine has no domain for).
<!-- SECTION:NOTES:END -->
