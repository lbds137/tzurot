# t312-final run report

Branch: cloud-test/t312-final-e3ee5ec95b-20270101T055554Z (base e3ee5ec95bd3cb48cb2756a69eeddee7f7f3c6ef)
Usage gate: go (week=77% stop 98%, test-only). Guard: allow. Setup: setup_rc=0, no install FAILED / git FAILED / MISSING / STILL MISSING lines.

Tiers (suite.rc=1 overall; see suite.out):

- build rc=0 wall=30s
- unit rc=1 wall=18s turbo: Failed @tzurot/clients#test; clients: Test Files 1 failed | 23 passed (24), Tests 1 failed | 251 passed (252). Failing test: src/routes/user/index.test.ts > "merged manifest equals the size of its inputs combined". Other packages' Test Files/Tests lines are all passing in unit.out.
- quality rc=1 wall=129s lint, format:check, codegen:routes, codegen:command-types all pass. First failing command: pnpm ops topology:check -> "packages/tooling/coverage-topology.json is out of sync with code".
- component rc=1 wall=308s Test Files 1 failed | 103 passed (104); Tests 1 failed | 1507 passed | 10 skipped (1518). Failing: services/bot-client/src/handlers/CommandHandler.component.test.ts > "has a stable option structure for every registered command" (snapshot diff shows an added `browse` command).
- integration rc=0 wall=18s Test Files 22 passed (22); Tests 81 passed (81) (includes contract tier).
- clean-tree rc=0 (no tracked file modified by the run).

MISSING / install FAILED / git FAILED / STILL MISSING lines: none.
Proxy note: telemetry.vercel.com:443 refused (403) x10 during the run; not a test failure.

No repo code changed. Only cloud-results/t312-final-e3ee5ec95b-20270101T055554Z/ added.
Not analysed, per spec.
