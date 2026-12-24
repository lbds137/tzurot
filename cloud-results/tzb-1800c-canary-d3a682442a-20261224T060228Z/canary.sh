set -u
. /tmp/cloud-env.sh
F=packages/conversation-history/src/deletedTurnGuard.ts
T=tests/e2e/deletedTurnMemory.integration.test.ts
mkdir -p /tmp/tiers
pnpm exec turbo run build --filter='./packages/*' --filter=@tzurot/ai-worker > /tmp/tiers/build.out 2>&1; echo "rc=$?" > /tmp/tiers/build.rc
pnpm test:integration $T > /tmp/tiers/asis.out 2>&1; echo "rc=$?" > /tmp/tiers/asis.rc
sed -i '/^    FOR SHARE$/d' $F
git diff > /tmp/tiers/mutation.diff
pnpm --filter @tzurot/conversation-history build > /tmp/tiers/rebuild.out 2>&1; echo "rc=$?" > /tmp/tiers/rebuild.rc
pnpm test:integration $T > /tmp/tiers/mutated.out 2>&1; echo "rc=$?" > /tmp/tiers/mutated.rc
sed -i 's/^    ORDER BY id$/    ORDER BY id\n    FOR SHARE/' $F
git status --porcelain --untracked-files=no > /tmp/tiers/after-revert.out
{ for t in build asis rebuild mutated; do echo "=== $t $(cat /tmp/tiers/$t.rc)"; tail -n 80 /tmp/tiers/$t.out; done; cat /tmp/tiers/mutation.diff; } > /tmp/suite.out
echo rc=1 > /tmp/suite.rc
