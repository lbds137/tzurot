# Cloud unit ci-defects-fa252b21bb-20261228T084649Z: report

Branch: cloud-test/ci-defects-fa252b21bb-20261228T084649Z (base fa252b21bb57c30d9d7fec3545bf38bb2de2c9d0)
Placement: vm, 4 CPUs, /home/user/tzurot (not owner machine).
Usage gate: sha256 matched; `cloud-gate: go week=44% stop 98%, test-only`. Guard status: allow.
Setup: setup_rc=0. No `install FAILED`, `git FAILED`, `MISSING`, or `STILL MISSING` lines.

Tiers (from suite.out):

- build rc=0 wall=25s
- unit rc=1 wall=122s
- quality rc=0 wall=442s
- component rc=0 wall=264s
- integration rc=0 wall=13s
- clean-tree rc=0 wall=0s
  Suite rc=1 (from unit).

Vitest summaries:

- unit: common-types 173 files / 5123 tests pass; api-gateway 243 / 4009 pass; conversation-history 41 / 791; clients 20 / 230; identity 9 / 261; cache-invalidation 12 / 324; config-resolver 6 / 208; embeddings 3 / 47; test-utils 8 / 97; test-factories 2 / 41; website 1 / 7; tooling 327 passed + 1 failed of 328 files, 6386 passed + 1 failed of 6387 tests.
  - No ai-worker or bot-client vitest summary line appears in unit.out. The unit tier ended after the tooling failure, so those two packages' summaries were not captured. Not analysed.
- component: 98 files / 1460 passed, 10 skipped (1470).
- integration: 19 files / 73 tests passed.

First failing command: none in quality (rc=0). The unit failure is in `@tzurot/tooling`: `src/turbo-inputs-coverage.test.ts`, test "repo-escape manifest > covers every static climb literal with a reads root of the same file". Assertion: uncovered climb literal `dev/workflow-job-contexts.test.ts: ../ x4 + codecov.yml -> codecov.yml`. Not analysed further, per the spec.

Files added: cloud-results/ci-defects-fa252b21bb-20261228T084649Z/ only. No repo code changed.
Unfinished: nothing else.
