# cloud-test tzb-t1764-2455bc90fc-20261220T131144Z report

Branch: cloud-test/tzb-t1764-2455bc90fc-20261220T131144Z, base 2455bc90fc62d87dc7030901eb962dedecb49256.
Gate: cloud-gate go (test-only). Guard: allow. Setup: setup_rc=0, no install/git FAILED, no MISSING lines.
Suite: rc=0 for all six tiers, no MISSING files.

| tier | rc | wall |
| build | 0 | 28s |
| unit | 0 | 184s |
| quality | 0 | 427s |
| component | 0 | 210s |
| integration | 0 | 12s |
| clean-tree | 0 | 0s |

Vitest summaries:

- component: Test Files 69 passed (69); Tests 958 passed | 13 skipped (971)
- integration: Test Files 13 passed (13); Tests 54 passed (54)
- unit (per package, turbo): api-gateway 232/3652; ai-worker 320/7729; bot-client 519/9424; common-types 156/4559; tooling 318/6105; clients 20/228; identity 8/269; conversation-history 12/281; cache-invalidation 12/324; config-resolver 6/203; embeddings 3/47; test-utils 7/92; test-factories 2/41; website 1/7. All passed.
- quality: no failing command (rc=0); gate-parity in sync.

Not done: nothing. No repo code changed. Results under cloud-results/tzb-t1764-2455bc90fc-20261220T131144Z/.
