/**
 * The `guard:hook-probes` registry and the vocabulary it matches on.
 *
 * Split from `check-hook-probes.ts` so the DATA (which hooks exist, which have
 * harnesses, and why the rest do not) sits apart from the logic that checks it.
 * The reason it earns its own module is that it grows on a different schedule:
 * every new hook adds a row here and nothing there.
 */

/** Directory holding the Claude Code hook scripts and their harnesses. */
export const HOOKS_DIR = '.claude/hooks';

/** Directory holding husky's git-lifecycle scripts (plus its own `_/` internals). */
export const HUSKY_DIR = '.husky';

/**
 * Per-probe ceiling. Measured with `DEFAULT_PROBE_CONCURRENCY = 4` (21 probes):
 * the whole set took 58s on CI; locally, `develop-code-commit-guard` took 104s
 * running alongside `pr-merge-review-check`, `board-commit-branch-gate`, and
 * `husky-pre-push` (load 8.2 -> 12.6), and earlier sequential runs measured
 * 66s at load ~14, 84s at load ~13, and 87s at load ~25. The ceiling keeps
 * that slowest local time under half of it, deliberately, because the
 * realistic non-hang cause of a slow probe is a loaded machine rather than the
 * probe itself. What it buys: a probe that blocks on a stale git lock or an
 * accidental network call fails fast and names itself, instead of stalling the
 * job until the step-level timeout with nothing attributable.
 */
export const PROBE_TIMEOUT_MS = 240_000;

export interface HookProbeEntry {
  /** Repo-relative path of the hook script under test. */
  hook: string;
  /** Repo-relative path of its probe harness, or null when there is none. */
  probe: string | null;
  /** Required when `probe` is null: why this hook has no harness yet. */
  unprobedReason?: string;
}

/**
 * The registry. Adding a hook script without adding a row here fails the
 * guard, which is the point — the decision to ship an unprobed hook should be
 * written down, not defaulted into.
 *
 * The `.husky/*` rows are here rather than in a separate guard because they
 * are the same class of artifact: shell that runs on every commit with no test
 * tier behind it. Their probes live in `.claude/hooks/` alongside the rest
 * (husky executes only its exact lifecycle filenames, so a probe dropped into
 * `.husky/` would be inert AND confusing).
 *
 * Probes run concurrently (`DEFAULT_PROBE_CONCURRENCY` in
 * `check-hook-probes.ts`), so every probe must isolate temp state under
 * `mktemp` or scope it by PID — never write to shared `/tmp/...` paths, fixed
 * branch names, or the repo working tree.
 */
export const HOOK_PROBES: HookProbeEntry[] = [
  {
    hook: '.claude/hooks/board-commit-branch-gate.sh',
    probe: '.claude/hooks/board-commit-branch-gate.probe.sh',
  },
  {
    hook: '.claude/hooks/claim-shape-guard.sh',
    probe: '.claude/hooks/claim-shape-guard.probe.sh',
  },
  {
    hook: '.claude/hooks/cloud-gate.sh',
    probe: '.claude/hooks/cloud-gate.probe.sh',
  },
  {
    hook: '.claude/hooks/cloud-guard.sh',
    probe: '.claude/hooks/cloud-guard.probe.sh',
  },
  {
    hook: '.claude/hooks/cwd-drift-guard.sh',
    probe: '.claude/hooks/cwd-drift-guard.probe.sh',
  },
  {
    hook: '.claude/hooks/develop-code-commit-guard.sh',
    probe: '.claude/hooks/develop-code-commit-guard.probe.sh',
  },
  {
    hook: '.claude/hooks/dispatch-spec-ledger-gate.sh',
    probe: '.claude/hooks/dispatch-spec-ledger-gate.probe.sh',
  },
  {
    hook: '.claude/hooks/no-verify-guard.sh',
    probe: '.claude/hooks/no-verify-guard.probe.sh',
  },
  {
    hook: '.claude/hooks/pr-body-ref-gate.sh',
    probe: '.claude/hooks/pr-body-ref-gate.probe.sh',
  },
  {
    // The ack file is reached through `$(id -u)`, so the probe shims `id` on
    // PATH beside `gh` and redirects it with no production change. An
    // env-var override was the earlier plan and was rejected: adding a bypass
    // surface to the one hook whose job is to be un-bypassable is the wrong
    // trade for test convenience.
    hook: '.claude/hooks/pr-merge-review-check.sh',
    probe: '.claude/hooks/pr-merge-review-check.probe.sh',
  },
  {
    hook: '.claude/hooks/pr-monitor-reminder.sh',
    probe: '.claude/hooks/pr-monitor-reminder.probe.sh',
  },
  {
    hook: '.claude/hooks/python-heredoc-edit-guard.sh',
    probe: '.claude/hooks/python-heredoc-edit-guard.probe.sh',
  },
  {
    hook: '.claude/hooks/removed-identifier-sweep.sh',
    probe: '.claude/hooks/removed-identifier-sweep.probe.sh',
  },
  {
    hook: '.claude/hooks/self-matching-pattern-guard.sh',
    probe: '.claude/hooks/self-matching-pattern-guard.probe.sh',
  },
  {
    // Decision logic for the pre-push tracker gate lives in the hook script (probeable)
    // rather than inline in .husky/pre-push, which stays a composer.
    hook: '.claude/hooks/tracker-dirty-push-gate.sh',
    probe: '.claude/hooks/tracker-dirty-push-gate.probe.sh',
  },
  {
    // Pre-push cloud-suite verdict (scratch | stamped | none); like the tracker
    // gate above, the decision logic lives in the hook script so .husky/pre-push stays a composer.
    hook: '.claude/hooks/cloud-stamp-push-gate.sh',
    probe: '.claude/hooks/cloud-stamp-push-gate.probe.sh',
  },
  {
    // Pre-push guard rejecting cloud-results/ outside cloud-test/* and cloud-results/* (TASK-1638).
    hook: '.claude/hooks/cloud-results-push-gate.sh',
    probe: '.claude/hooks/cloud-results-push-gate.probe.sh',
  },
  {
    hook: '.claude/hooks/session-start.sh',
    probe: '.claude/hooks/session-start.probe.sh',
  },
  {
    // Was unprobed ("a miss degrades to a missing suggestion, never a wrong
    // action") until the review-response branch's regex went through three
    // wrong shapes in a row — an unanchored match, a gap whitelist that
    // dropped real positives, and a whole-prompt exclusion that let an
    // unrelated clause veto a genuine trigger. The unprobed reasoning covered
    // the hook's ACTION but not its regex CORRECTNESS. Full history lives in
    // skill-eval.sh above the branch; do not restate the count here.
    hook: '.claude/hooks/skill-eval.sh',
    probe: '.claude/hooks/skill-eval.probe.sh',
  },
  {
    // Partial by design, and the probe's own header says so: it pins the
    // temporal-marker block's two regexes and their AND, not the whole hook.
    // Driving the other blocks means running the hook for real, whose first
    // act is lint-staged followed by codegen — minutes per invocation against
    // a gate budgeted in seconds.
    hook: '.husky/pre-commit',
    probe: '.claude/hooks/husky-pre-commit.probe.sh',
  },
  {
    hook: '.husky/commit-msg',
    probe: null,
    unprobedReason:
      'Two steps, each verified elsewhere: the session-URL grep is a one-line literal ' +
      'match, and commitlint has its own test suite. Only the `|| exit 1` wiring is ' +
      'unpinned — it guards against a future always-zero step being appended after ' +
      'commitlint, which is what the retired rider-checklist banner used to be.',
  },
  {
    // Partial by design, and the probe's own header says so: it pins which path
    // the hook takes (docs-only exit or the code path) and whether turbo is
    // scoped by --filter, with `pnpm` and `uv` stubbed. It does not run the gates
    // themselves; driving them means running the whole pipeline the hook wraps.
    // The hook composes its own check list rather than calling `pnpm quality`,
    // and `guard:hook-probes` is deliberately not in that list: that gate belongs
    // to CI and an explicit `pnpm quality`, as the backstop rather than the loop.
    hook: '.husky/pre-push',
    probe: '.claude/hooks/husky-pre-push.probe.sh',
  },
];

/**
 * Extensions that make a file in `.claude/hooks/` a hook script.
 *
 * Broader than the bash the directory currently holds, because a Claude Code
 * hook is any executable command — a future `.py` or `.mjs` hook must not slip
 * past the registry-parity check just because nobody thought to widen this. The
 * executable BIT would be the more natural discriminator, but husky's scripts
 * are mode 644 (v9 sources them rather than exec'ing them), so it cannot serve
 * as one rule across both directories; extension does.
 *
 * A non-script file (README, .json fixture) is correctly ignored.
 */
export const HOOK_SCRIPT_EXTENSIONS = ['.sh', '.bash', '.js', '.mjs', '.cjs', '.py', '.ts'];

/**
 * Suffixes that look like a hook script but are companion files.
 *
 * Only `.probe.sh` is in use today. The rest cover cases that do not exist yet
 * and would be confusing when they do: the first `.ts` hook will carry a
 * colocated `foo.test.ts` by this repo's own colocation rule, shared types for
 * it would land as a `.d.ts`, a bash hook could grow a `foo.test.sh`, and a
 * `.py` hook a `foo_test.py`. Without these the guard would demand a registry
 * row for a test or declaration file rather than for a hook.
 *
 * Two known limits, both stated rather than engineered around, because each
 * costs more machinery than the case is worth today:
 *
 * 1. Matching is suffix-only — it does NOT check that a base hook exists. A
 *    file named `cleanup.test.sh` with no `cleanup.sh` beside it reads as a
 *    companion and is dropped from discovery entirely, so it would never be
 *    reported as unregistered. Requiring the base to exist would close that,
 *    but it would also flag a standalone `types.d.ts` (declaration files
 *    legitimately have no same-named source) as an unregistered hook — trading
 *    one confusing outcome for another. If a real hook ever needs one of these
 *    names, give it a normal name instead.
 * 2. pytest's OTHER convention, `test_foo.py`, is a PREFIX and cannot be
 *    expressed here. If a Python hook ever lands, either name its test
 *    `foo_test.py` or teach this check about prefixes — don't assume it's
 *    covered.
 */
export const HOOK_COMPANION_SUFFIXES = [
  '.probe.sh',
  '.test.sh',
  '.test.ts',
  '.test.js',
  '.d.ts',
  '_test.py',
];

/**
 * Git's client-side hook names (githooks(5)). Used as the allowlist for
 * `.husky/`, because git invokes hooks by these exact filenames and nothing
 * else: a file there with any other name — a README, a stray editor swap file,
 * husky's own `_/` directory — is by definition not a hook, so matching on the
 * name is exact rather than heuristic. That is what makes the registry-parity
 * check apply to husky in BOTH directions: a newly added `.husky/post-checkout`
 * is reported as unregistered, while a committed README is correctly ignored.
 *
 * Kept exhaustive rather than trimmed to what husky plausibly uses — the rare
 * entries cost one line each, and a missing name fails in the silent direction
 * (a real hook that no row covers).
 */
export const GIT_HOOK_NAMES = [
  'applypatch-msg',
  'commit-msg',
  'fsmonitor-watchman',
  'p4-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
  'p4-prepare-changelist',
  'post-applypatch',
  'post-checkout',
  'post-commit',
  'post-index-change',
  'post-merge',
  'post-rewrite',
  'pre-applypatch',
  'pre-auto-gc',
  'pre-commit',
  'pre-merge-commit',
  'pre-push',
  'pre-rebase',
  'prepare-commit-msg',
  'push-to-checkout',
  'reference-transaction',
  'sendemail-validate',
];
