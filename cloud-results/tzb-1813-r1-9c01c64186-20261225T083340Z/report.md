# Cloud unit tzb-1813-r1-9c01c64186-20261225T083340Z: report

Branch: cloud-test/tzb-1813-r1-9c01c64186-20261225T083340Z (base 9c01c641860e7f9e2472639e00113196e5befe53)
Placement: hostname vm, 4 CPUs, /home/user/tzurot. Not the owner's machine.
Usage gate: `cloud-gate: go week=76% stop 98%, test-only`. Pinned digest matched. Guard status: allow.
Setup: setup_rc=0. No `install FAILED`, `git FAILED`, `MISSING`, or `STILL MISSING` lines.

Tiers (rc, wall from suite.out):

- build: rc=0, 32s
- unit: rc=0, 205s. 14 packages, all green. Per-package totals: 34,902 passed, 8 skipped (derived by summing the 14 summaries; no single vitest total).
- quality: rc=0, 384s. No failing command.
- component: rc=0, 251s. Test Files 92 passed (92); Tests 1354 passed | 10 skipped (1364).
- integration: rc=0, 13s. Test Files 17 passed (17); Tests 67 passed (67).
- clean-tree: rc=0, 0s.

Suite rc: 0. No tier failed. No changes to repo code.
Proxy note: telemetry.vercel.com was refused by the agent proxy (403) during the build. It is a telemetry host, not a test failure.
