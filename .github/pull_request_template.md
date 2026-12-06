## Description

### What does this PR do?

<!-- Describe your changes in 1-3 sentences -->

### Why is this change needed?

<!-- Explain the problem this solves or feature this adds -->

## Quality Checklist

Before submitting, please verify:

- [ ] **Tests pass locally** (`pnpm test`)
- [ ] **Code follows project style** (linting and formatting)
- [ ] **No console.logs or debugging code left behind**
- [ ] **Error handling is appropriate** (no silent failures)
- [ ] **Changes are documented** (if public APIs changed)
- [ ] **Any new `?` (optional) field in `prisma/schema.prisma` has a triple-slash comment explaining the null semantics** (state machine? default-fallback? deferred-set?) — see `.claude/rules/03-database.md`

## Testing

### Test coverage

<!-- Describe what tests were added or updated -->

- [ ] Unit tests added/updated for new functionality
- [ ] Existing tests still pass
- [ ] Edge cases considered
- [ ] If this adds a mode, flag or entry point to an existing pipeline: this description carries a `## Mode contract` section (`.claude/rules/02-code-standards.md` § A New Mode Into an Existing Pipeline Needs a Mode Contract)

### Manual testing performed

<!-- List steps you took to verify this works -->

1.
2.
3.

## Breaking Changes

- [ ] **This PR contains NO breaking changes**
- [ ] This PR contains breaking changes (explained below)

<!-- If breaking changes, explain what breaks and migration path -->

## Additional Context

<!-- Any additional information reviewers should know -->
<!-- Links to related issues, discussions, or documentation -->

---

**Tips for a smooth review**:

- Keep PRs focused on a single concern when possible
- Break large changes into smaller, reviewable chunks
- Update tests alongside code changes
- Ask questions if you're unsure about an approach
