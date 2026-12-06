---
id: TASK-1553
title: >-
  Rethink LOW_RESOURCE_MODE as one resource-profile switch covering turbo,
  vitest, eslint and stryker, with a documented auto-on rule
status: Done
assignee: []
created_date: '2026-11-25T19:18:00Z'
updated_date: '2026-12-06T14:56:48Z'
labels:
  - area:tooling
  - size:L
  - state:ready
dependencies: []
priority: high
ordinal: 1548000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila asked (2026-11-25, via the Deck session) for LOW_RESOURCE_MODE to be rethought and refactored so it is more useful. Two drivers:

1. Fleet reuse: Deck Platform TASK-383 (fleet operating modes) wants a cloud variant of a low-resource mode, because cloud VMs have 4 cores (see TASK-1092, Done). The same modes should work on the Deck. The Tzurot flag is the existing model, so shape it so the fleet can reuse the idea.
2. Evidence: at 11:37 on 2026-11-25 Tzurot B ran 5 eslint processes in parallel at 1.0 to 1.4 GB each (about 6 GB). Free memory fell to 1.26 GB and the memory reaper killed another session job. So on the Deck either the mode was not on, or it does not cover that path. Step one is to find out which.

Current readers (git grep LOW_RESOURCE): .husky/pre-push, package.json, the stryker configs, .env.example, .claude/rules/05-tooling.md, the husky pre-push probe, and the root vitest.config.ts per 05-tooling. TASK-829 (turbo concurrency not reached by the flag, still To Do) is a member of this pass; TASK-1517 (worktrees read the flag only from the checkout-local .env) shipped.

What:
- One switch, one place that derives every knob from it: turbo --concurrency, vitest maxWorkers, eslint concurrency (turbo lint fan-out), and stryker concurrency.
- A documented auto-on rule (nproc, MemAvailable) so it does not depend on a remembered .env line, and an explicit off.
- A cloud profile next to the Deck profile.
- Diagnose the 11:37 path first: which command spawned the 5 eslint processes, and was the flag set?

Acceptance: with the switch on (or auto-on), a bare pnpm lint, pnpm test, pnpm quality and the pre-push hook each stay within the documented process and worker caps on the Deck; 05-tooling.md Resource Constraints names the switch and the auto rule; the derivation is reusable by the fleet (a documented contract, not Tzurot-only prose).

## Diagnosis (2026-11-25, tzurot-a)

The flag was SET; the path is not covered. Observed: B's transcript shows `export LOW_RESOURCE_MODE=1 NODE_OPTIONS=--max-old-space-size=3072` then quality piece 1 (`pnpm lint` = bare `turbo run lint`) launched at 16:35:49Z; the mem-pressure log shows avail 6050 MB (16:35Z) -> 2050 MB (16:37Z). The eslint process count and its tie to that command are inferred from timing. Also: the `tzurot-b` clone has no `.env` and the Deck has 8 cores, so neither the .env fallback nor the pre-push <=4-core auto-detect can fire there.

Second, larger finding (runtime-verified, turbo 2.11.13): turbo runs in STRICT env mode and drops `LOW_RESOURCE_MODE` before the task process. Probe: `LOW_RESOURCE_MODE=1 NODE_OPTIONS=--require <print-env preload>` through the native turbo binary on `@tzurot/identity#test` printed `LRM=[]` in the task's pnpm process (NODE_OPTIONS, the positive control, did arrive). So vitest.config.ts `maxWorkers: 1` has never engaged under any `turbo run test`, the pre-push included; the pre-push and vitest.config.ts comments claiming the export reaches vitest are false. The husky pre-push probe stubs pnpm, so it never crosses this seam. Flipping LOW_RESOURCE_MODE leaves the task hash unchanged (82d647e8d3c1e06f both ways), so pass-through env is cache-neutral. `TURBO_CONCURRENCY=bogus` still fails flag validation on 2.11.13, so turbo reads the env var natively.

## Slice 2 notes (from PR #2815 review round 1)

- Grep-sweep `LOW_RESOURCE_MODE` and `max-old-space-size` across `.claude/` and `docs/` (not just the files named above): `git grep -n -E 'LOW_RESOURCE_MODE|max-old-space-size' -- .claude docs`. Every hit either moves to the resolver's vocabulary or gets a stated reason to stay.
- `.husky/pre-push` hard-codes `--max-old-space-size=2048` twice; the low profile's 3072 replaces both when the hook moves to `resource:env` (closes TASK-1066's one-value acceptance with test:low-mem, which round 1 routes through the wrapper).
- Round 1 probes (driver, 11-25): unwrapped `CI=true turbo run test` delivers `CI=[true]` to vitest, so no `CI` passthrough is needed; group SIGINT reaches a wrapped child 3 times, but turbo shuts down the same wrapped or bare, and SIGTERM to the wrapper alone takes turbo and its tasks down.
- Round 3 trap: `.husky/pre-push` exports `CI=true` before its turbo run, and the resolver's auto rule checks `CI` first, so an unflagged hook run resolves `full` (3 vitest workers) today. Slice 2 resolves the profile BEFORE that export, or keeps `CI` out of the resolver's input, and its probe covers a hook run with no `.env` flag.
- Round 5 carries (low/nit, ride slice 2): (a) `TURBO_CONCURRENCY=50%` (turbo accepts it) throws `UsageError` in `profile.ts` `parsePositiveIntKnob`; pass `N%` through, or name percentages in the error and `resource-profiles.md`, with one `profile.test.ts` case. (b) `commands/resource.ts` header says the pre-dotenv snapshot holds "the two profile keys" (it holds the five `PROFILE_ENV_KEYS`), and `profile.ts` `ProfileInput.envFileValues` doc lists two of its four producers (exec.ts, resource command; also vitestProfile.ts, spawnEnv.ts). (c) `envFile.ts` `readEnvFileKey` strips ` #` comments before unquoting, so `"low # x"` mis-parses; fix the order once the hook stops being a second reader.
- Round 6 carry (nit): `profile.ts` `ProfileInput.envFileValues` restates `EnvFileValues` inline; use `import type { EnvFileValues } from './envFile.js'` (type-only, keeps profile.ts I/O-free) so a third .env key cannot drift between the two. Slice 1 shipped as PR #2815 (merged 2026-11-26).
- 11-29 claim released (stale tzurot-a assignee): slices 2-3 wait their turn in the Tzurot queue, behind the TASK-1605/1606 PR, the cloud-guard vendor PR and the beta.255 cut.
- 12-05 claim released by Deck (fleet CLAIM-STALE: tzurot-b claim idle 24h, no B session; z.ai lane at its stop). Slice 2 (pre-push via the resolver) shipped as PR #2885, merged 2026-12-05T03:09Z; TASK-1066 closed with it (d14dcb66c). Remaining: whatever of slice 3 (cloud profile, auto-on rule doc, fleet contract) and the round 5/6 carries #2885 didn't take; re-check against #2885's diff before claiming.
- 12-06 CLOSED at ship of slice 3 (PR #2887, merged 2026-12-06T14:55Z: Stryker concurrency is a profile knob, low 2 / cloud 2 / full 4, explicit STRYKER_CONCURRENCY wins). Acceptance walk: one switch deriving turbo concurrency, vitest workers, heap and stryker concurrency (`profile.ts` PROFILE_KNOBS); eslint fan-out is capped through turbo lint concurrency, since root `lint`/`test`/`typecheck` run through `resource/exec.ts` (package.json:15,24,27); auto rule (CI, then <=16 GiB low, <=4 CPUs cloud, else full) is named in 05-tooling.md and documented in resource-profiles.md, which is the fleet-reusable contract; cloud profile exists. Runtime evidence: pnpm test caps observed in #2815 (all 14 vitest tasks printed the low profile with 1 worker and the 3072 heap); pre-push resolution probed live in #2885; Stryker runner count probed in #2887 (`stryker run --dryRunOnly` in packages/identity: 2 runners on low, 3 with STRYKER_CONCURRENCY=3). The pnpm lint / pnpm quality process caps are code-read only (resolver gives turbo concurrency 1 on low); the ps-observed check stays with TASK-829 (state:observable). Carries: (a) and (c) and round 6 shipped in #2885; (b)'s header now names the keys but miscounts them (five, six since #2887) and is carried in the owner-local carried-lows file with the #2887 r3/r4 lows for the next resource-profile PR.
<!-- SECTION:DESCRIPTION:END -->
