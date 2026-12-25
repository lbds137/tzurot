# Cloud test report: tzb-1797r2-3f9d5173c6-20261225T062918Z

Branch: cloud-test/tzb-1797r2-3f9d5173c6-20261225T062918Z
Head: a25901a88 (results commit on base 3f9d5173c695d3a1ab696de9abd031339b8a618f)
Gates: usage gate go (test-only); cloud-guard allow; setup_rc=0.
Setup: no install FAILED, git FAILED, MISSING, or STILL MISSING lines.

Tiers (rc, wall from suite.out):

- build rc=0 29s
- unit rc=0 193s
- quality rc=0 423s (no failing command)
- component rc=0 258s
- integration rc=0 15s
- clean-tree rc=0 0s

Vitest summaries:

- unit: 14 vitest summaries, all green; bot-client 543 files / 10245 passed, 8 skipped; ai-worker 325 files / 7844 passed; tooling 323 files / 6250 passed
- component: 91 files passed, 1343 passed, 10 skipped
- integration: 17 files passed, 67 passed

No code changed. Results in cloud-results/tzb-1797r2-3f9d5173c6-20261225T062918Z/.
