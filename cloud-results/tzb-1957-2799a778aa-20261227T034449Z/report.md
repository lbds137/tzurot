# cloud-test tzb-1957-2799a778aa: report

Branch: cloud-test/tzb-1957-2799a778aa-20261227T034449Z
Head: eda6a11da96f9b5ad553a65b8eb25415995ac58e (suite run on 2799a778aa)
Gate: usage-meter cloud-gate go, test-only; guard allow.
Setup: rc=0, no install FAILED / git FAILED / MISSING lines.
Tiers (rc, wall):
build 0 39s | unit 0 251s | quality 0 614s
component 0 405s | integration 0 23s | clean-tree 0 0s
Unit: all 14 packages pass (tier rc=0) (bot-client 557 files/10499 tests, 8 skipped; common-types 4937; api-gateway 3945; ai-worker 7886; tooling 6262).
Component: 98 files, 1400 passed, 10 skipped.
Integration: 19 files, 73 passed.
Proxy: 18 refused connections to telemetry.vercel.com during unit/quality (403). Not a test failure.
