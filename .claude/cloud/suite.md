Run this repo's full test tiers once on this VM and return the complete output through git. This is a test run: change no repo code. The only files you add are under `@RESULTS@/` (that placeholder is replaced with the run's results directory when this spec is dispatched; if you are reading this file from inside the repo rather than a dispatched prompt, stop and ask the dispatcher for the interpolated copy).

All paths are relative to the checkout root, and every step runs from there.

The tiers, run sequentially by `.claude/cloud/run-suite.sh`, each continuing past the previous one's failure: `build` (`pnpm exec turbo run build --continue=dependencies-successful`, every package and service), `unit` (`pnpm test --continue=dependencies-successful`), `quality` (every check in `package.json`'s `scripts.quality`, continuing past failures, with `--continue=dependencies-successful` on turbo-backed checks), `component` (`pnpm test:component`), `integration` (`pnpm test:integration`, which includes the contract tier), and `clean-tree` (no tracked file modified by the run). Voice-engine Python is not a tier; the pre-push hook keeps it local. Together the tiers exceed the 10-minute Bash cap, so they run in the background.

1. After Step 0, start the run at once in one Bash call:

   `rm -f /tmp/suite.rc; nohup bash .claude/cloud/run-suite.sh >/tmp/run-suite.log 2>&1 &`

2. Poll. In each Bash call (timeout 600000 ms) run:

   `timeout 580 bash -c 'until [ -f /tmp/suite.rc ]; do sleep 30; done'; cat /tmp/suite.rc 2>/dev/null; ls /tmp/tiers`

   `/tmp/suite.rc` is written last, so its appearance means the run finished. Make at most 20 such calls. If it still does not exist, check liveness with `pgrep -a -f '[r]un-suite.sh'`: the bracket form is required, because a pattern without the bracket appears in your own wrapper shell's command line, pgrep matches that shell and does not exclude its parent, so the check would always report "alive". If nothing matched, the run died: report that, and still do step 3 with whatever exists.

3. In ONE Bash call, copy the results:

   `mkdir -p @RESULTS@; git rev-parse HEAD > @RESULTS@/head.txt; for f in cloud-setup.out suite.out suite.rc run-suite.log; do if [ -f "/tmp/$f" ]; then cp "/tmp/$f" @RESULTS@/; else echo "MISSING: /tmp/$f (that step never ran)" | tee -a @RESULTS@/missing.txt; fi; done; if [ -d /tmp/tiers ]; then cp -r /tmp/tiers @RESULTS@/; fi; { nproc; free -g; uname -a; } > @RESULTS@/host.txt`

   `head.txt` is the tree the suite ran on. A MISSING line lands both in `@RESULTS@/missing.txt` and in your report.

4. `git add @RESULTS@ && git commit -m "cloud-test: suite output"`, then push the `cloud-test/*` branch you were started on (never `main`) to origin. Open no PR. The pushed files are the deliverable: the driver reads them from git, not from your report.

5. In the report give: each tier's rc and wall time (from `/tmp/suite.out`), the vitest summary lines for each test tier (`Test Files`, `Tests`), every failing command inside the quality tier (from the Quality summary section), and every `MISSING`, `install FAILED`, `git FAILED`, and `STILL MISSING` line verbatim. Do not analyse failures.
