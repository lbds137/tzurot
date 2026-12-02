---
id: TASK-1371
title: Override minimatch to 11.x for GHSA-g3hv-75wg-m249 (Dependabot 199)
status: Done
assignee: []
created_date: '2026-11-09T00:38:00Z'
updated_date: '2026-11-19T03:52:00Z'
labels:
  - area:deps
  - size:S
  - state:observable
dependencies: []
priority: medium
ordinal: 1354000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Dependabot alert 199 (medium, GHSA-g3hv-75wg-m249) flags minimatch >=7.0.0 <11.0.1; the lockfile resolves one copy, 10.2.6, pulled only by dev tooling (eslint 10.x, @eslint/config-array, eslint-plugin-import-x, eslint-plugin-sonarjs, @typescript-eslint/typescript-estree, @stryker-mutator/core, @ts-morph/common). pnpm ops security:advisories classifies it transitive, so Dependabot can never open a PR (not a dependabot.yml coverage gap). The existing root package.json pnpm.overrides entry "minimatch@>=10.0.0 <10.2.3": ">=10.2.3 <11.0.0" also caps it below the fix.

What: replace that override with one forcing the 7-11.0.0 range to ^11.0.5 (latest 11.x per pnpm view, engines node 18|20|>=22), pnpm install, confirm the lockfile resolves only 11.x, then run pnpm quality (lint is the main consumer) and the full test suite; its own PR.

Acceptance: security:advisories reports no open advisory; lint, quality and tests green; ships with the beta.243 release preflight per /tzurot-git-workflow (ride transitive fixes via override).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Code shipped in PR 2727 (f8d1309d9, 2026-11-09). Alert 199 closed on main. Widened in PR 2858 (c32d4f824, 2026-12-01) for GHSA-cf2h-pxjq-68xw (Dependabot alert #206, high, `>=11.0.0 <=11.0.6`): selector is now `minimatch@>=7.0.0 <11.0.7` → `>=11.0.7 <12.0.0` (resolves `eslint@10.8.0` and `@stryker-mutator/core@10.1.1` to `11.0.9`). Override removal condition: drop `minimatch@>=7.0.0 <11.0.7` from `pnpm.overrides` only once every consumer (`eslint`, `@eslint/config-array`, `@typescript-eslint/typescript-estree`, `@stryker-mutator/core`, `@ts-morph/common`) resolves `>=11.0.7` on its own (`pnpm view <pkg> dependencies.minimatch`), not merely `^11`; until then it prevents pulling vulnerable `11.0.0–11.0.6` or `<11` copies. Post-release check for alert #206 (`pnpm ops security:advisories` after `beta.255` lands on `main`) is tracked on `backlog/now.md` and `CURRENT.md`.
<!-- SECTION:NOTES:END -->
