# tzb-317-r2b run report

Branch: cloud-test/tzb-317-r2b-5b0f64f567-20261227T210918Z
Base: 5b0f64f567a580d7ba45b0ffe249e8ec142725ad (verified present)
Placement: hostname=vm, nproc=4, path /home/user/tzurot (not owner machine)
Usage gate: digest matched; "cloud-gate: go week=68% stop 98%, test-only"
Guard status: allow
Setup: setup_rc=0; no install FAILED, git FAILED, MISSING, STILL MISSING or refusing lines

Tiers (suite.out):

- build rc=0 wall=32s
- unit rc=0 wall=203s bot-client: Test Files 559 passed, Tests 10538 passed | 8 skipped
- quality rc=0 wall=466s no failing command
- component rc=0 wall=288s Test Files 98 passed (98); Tests 1403 passed | 10 skipped (1413)
- integration rc=0 wall=16s Test Files 19 passed (19); Tests 73 passed (73)
- clean-tree rc=0 wall=0s

Overall suite.rc=0. No repo code changed. Only file added: cloud-results/tzb-317-r2b-5b0f64f567-20261227T210918Z/
Notes: the unit tier's only vitest summary line in suite.out is bot-client; other packages did not print one under that grep.
Proxy: 18 telemetry.vercel.com connections refused (403) during the run; not a tier failure.
