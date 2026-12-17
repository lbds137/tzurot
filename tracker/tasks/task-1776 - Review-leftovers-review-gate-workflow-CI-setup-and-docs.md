---
id: TASK-1776
title: 'Review leftovers: review gate workflow, CI, setup and docs'
status: To Do
assignee: []
created_date: '2026-12-17T20:09:00Z'
labels:
  - area:ci
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1740000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Small leftovers from reviews of merged PRs, gathered here so they are visible. Each line was read against the code on 2026-12-17 and was still open then; the evidence is in brackets (shortened).

How to use it: a PR that touches one of these areas can take any of its lines. Tick a line when it ships (add the PR number) or when it is declined (add the reason). Check the line against the code first; a line marked "not confirmed" needs that most. The task is done when every line is ticked.

- [ ] L018.4 ci develop classification: Comment (or drop) the paths-filter base expression, add the 40-hex fail-open validation, reword the exit-2 wording to 'in the fetched window (up to 30 per event)', and add the both-pages-full Math.max pin. [ci.yml:796 keeps `base: ${{ inputs.before && ... || '' }}` with no explicitness note; classifier at ci.yml:98-101 checks -n/all-zeros/cat-file but no ^[0-9a-f]{40}$; SKILL.md:437 still says 'no code run in the last ...]
- [ ] L036.3 cloud lane setup: Add the TZUROT_TEST_LANE env to setup.sh, the UV_STUB_FAIL husky probe, and the step0.md root/sudo note. [TZUROT_TEST_LANE appears nowhere in .claude/cloud/setup.sh; UV_STUB_FAIL appears nowhere in .husky or .claude; .claude/cloud/step0.md carries no root/sudo note]
- [ ] L035.1 component test seeding (not confirmed): Locate the test first, then batch its inserts only if the component tier's runtime actually matters. [Could not locate a PGLite test seeding ~405 rows one INSERT at a time — searched ai-worker, conversation-history and api-gateway for ~400-iteration seeding loops, literal 40x counts and truncation-named tests without ...]
- [ ] L019.3 machloket e2e: Rename the test, add a quiet window or sentinel message before the partials canary assertion, and narrow the joinGuild 404 to Unknown Member if Machloket sends 10007. [tests/e2e/machloket/messages.e2e.test.ts:264 test still named 'post-reconnect shape'; :316-323 asserts createIdx === -1 right after the message resolves with no quiet window/sentinel; instance.ts:294-296 joinGuild ...]
- [ ] L001.1 prompt rendering docs: Fix the formatSingleHistoryEntryAsXml docstring to show `t="2026-12-01 (Tue) 12:00"` instead of `time="2m ago"`. [services/ai-worker/src/jobs/utils/conversationUtils.ts:275 docstring still reads `<message ... time="2m ago">` — the real attribute is `t=` in absolute form]
- [ ] L002.1 prompt rendering docs: Reword the Fixture-validity comments to say the fixture stays zone-sensitive for the real-formatter tests in storedReference.test.ts. [services/ai-worker/src/jobs/utils/conversationUtils.test.ts:583-584 comment still claims deleting zone-threading would pass 'every assertion below', but those assertions now go through the zonesSeenForQuote() mock ...]
- [ ] L010.1 review gate workflow: Either reject odd-count fence-delimiter lines or accept and scope the PR-body acknowledgment into the workflow comment. [.github/workflows/claude-code-review.yml:363-367 lasts_fresh still strips only trailing ASCII whitespace and outer backticks, so a verdict inside a fence info string promotes a PASS at the gate grep (:387)]
- [ ] L011.1 review gate workflow: Decide the no-post branch on claude[bot] comment count instead of empty extracted text. [claude-code-review.yml:388 `elif [ -z "$fresh" ]` still decides the no-post branch on empty text; the release-path branch (~:427) uses a comment count but the develop gate does not]
- [ ] L012.1 review gate workflow: Scope the comment shapes to backtick fences or drop the re-run advice when a fresh comment contains BLOCK. [claude-code-review.yml:386 BLOCK grep is anchored `^VERDICT: BLOCK $sha[[:space:]]*$` over lasts_all output; :373 comment acknowledges tilde fences/short shas/indent are missed — ~~~, __bold__, trailing punctuation ...]
- [ ] L013.1 review gate workflow: Accept as a documented gap or add a canary/extract-and-test harness for the jq one-liners. [No test tier exists for workflow YAML; the lasts_fresh/lasts_all behavior claims at claude-code-review.yml:346-353 carry no pinning test]
- [ ] L013.2 lane routing (lane-port PR, same gap as L013.1): the CLAUDE_REVIEW_LANE case logic, the lane-gated arm ifs and the author-family ordering carry no automated test either; pinned at edit time by structural greps + actionlint (workflow YAML has no test tier), runtime proof is each lane value's first live review run. [claude-code-review.yml review-outcome case block + release-zai gate; lane port PR of 2026-12-17]
- [ ] L014.1 review gate workflow: Add the locale hedge or prefix the greps with LC_ALL=C. [claude-code-review.yml:351 comment still says 'an NBSP suffix refuses' with no U+2003/C.UTF-8 hedge and no LC_ALL=C on the greps (:386-387)]
- [ ] L015.1 review gate workflow: Say 'ASCII trailing space' instead of 'any trailing space'. [claude-code-review.yml:349 comment still reads 'the verdict grep's [[:space:]]* absorbs any trailing space']
- [ ] L016.1 review gate workflow: Open the list with 'e.g.' or say 'any text after the verdict line'. [claude-code-review.yml:373 exception list '(a short sha, a tilde fence, leading indent — is not recognized)' reads as closed]
- [ ] L017.1 review gate workflow: Reword to 'refused by the `if`, and at the Merge re-read after a retarget'. [claude-code-review.yml:426-427 comment still says a main-targeted PR 'is refused at the Merge re-read', but the automerge job `if` at :439 refuses base.ref == 'main' before any merge step]
- [ ] L051.1 minimatch override: Drop the dead `"minimatch@<3.1.4"` pnpm.override (no 3.x minimatch left in the lockfile) or annotate why it stays. [package.json:140 still carries it alongside the 7-to-11 override at :141 (tzurot-b lows #2903, verified 2026-12-17)]
- [ ] L052.1 health-extras assertion: Add an independent `expect(entityGlyphBudgetTotal()).toBeGreaterThan(0)` beside the rebuilt-expectation assertion (same shape for the raw-content sibling); re-wrap the header JSDoc line at health-extras.ts:11. [health-extras.test.ts:325-332 asserts toContain of a template literal built from entityGlyphBudgetTotal() — no independent >0 assertion (tzurot-b lows #2920, read 2026-12-17)]
<!-- SECTION:DESCRIPTION:END -->
