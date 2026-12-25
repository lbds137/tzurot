# Cloud test run t3090r2-c4fc87da9f-20261225T050114Z

Branch: cloud-test/t3090r2-c4fc87da9f-20261225T050114Z
Head: 066b89837791541460361280e2dd36a6d9e1ecae (results commit "test: suite output"); suite ran on c4fc87da9f6d6bd2cc4bd426206fcd0d082b64f4
Verdict: GREEN. All six tiers rc=0. No repo code changed.

Gates

- Placement guard: host "vm", 4 CPUs, path /home/user/tzurot. Not the owner's machine.
- Usage gate: pinned sha256 matched; "cloud-gate: go week=75% stop 98%, test-only".
- cloud-guard --status: allow.
- Setup (setup_rc=0): no MISSING, install FAILED, git FAILED, or STILL MISSING lines.

Tiers (rc, wall from suite.out)

- build rc=0 31s
- unit rc=0 209s per-package vitest, all passed (no aggregate line; 14 packages)
- quality rc=0 439s no failing command
- component rc=0 283s Test Files 90 passed (90); Tests 1321 passed | 10 skipped (1331)
- integration rc=0 16s Test Files 17 passed (17); Tests 67 passed (67)
- clean-tree rc=0 0s

Notes

- During the run the agent proxy refused 19 connections to telemetry.vercel.com (403). Not a test failure.
- Output in cloud-results/t3090r2-c4fc87da9f-20261225T050114Z/ (suite.out, suite.rc, tiers/*, cloud-setup.out, host.txt, head.txt). No missing.txt.
- No PR opened.
