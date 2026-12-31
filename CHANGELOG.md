# Changelog

## [Unreleased]

- Core: a Set up step that stops because a program is missing names it: "npm was not found. Install npm on the computer
  or server where this runs, then start again". It only said that repair is disabled for this stage.
- Core: a test, check or baseline step whose own command is not installed (`pytest`, `npm`) ends the run at once with the
  same sentence. No AI repair and no new round is paid for: neither can install a program. A tool that another tool starts
  (npm, then `vitest`) is still repaired, as the project can add it.
- Core: the run's outcome and `onRunFinished` carry `missingTool: true` when a program has to be installed.
- Core: a command step that may not be repaired says why it failed, when its output has a line that tells.
- Core: a step the core refuses before any agent starts (no free place, an SDK or plugin update, too many requests) waits
  and asks again every five seconds, for at most half an hour and never past the run's own time budget. It ended the run
  before. Stop ends the wait at once. This holds for steps, repairs and step reviews. After the wait the list of files that
  were already changed is read again, so an edit made meanwhile is never put back.
- Core: waits count real time, not timer ticks. In a webview in the background a wait of 5 seconds took 40 or more.
- Core: the wait is a function of its own, `whenTaken` in `agent-call`, for every caller of the core's agent route.
- Core: the improvement review waits in the same way. `isStopped` ends the wait, `onWait` tells the host why it waits.
- Auto Tasks: a custom task waits in the same way. It failed before. `onWait` tells the host why it waits.
- Core: the line of a call that waits reads `waiting for its turn: <why>`. It said `waiting to start`.
- Core: the Doc Writer shares a doc index of more than five pages out over several agent calls, up to three at a time.
  One call for all pages re-read its earlier pages on every turn and could stop at the core's turn limit. The calls share
  the step's time and the run's spend; a prompt the user wrote stays one call.
- Core: a Refactor apply whose reply forgets its `Applied: R<n>` line is no longer run again when the plan already shows
  that batch as done or skipped. In a real run this cost 4 of 12 AI calls. The checks of the changed files are unchanged.

## [0.8.0] - 2026-12-29

- loop-kit is now under the MIT licence. Each package ships the licence text.
- Core: a Regression sweep that was stopped says how many faults it checked, not how many there are.
- Core: a lesson from another project that does not fit beside the step's own is refused and stays in the inbox. It was
  cut to fit, and the rest was lost.
- Core: a run with several noisy steps keeps a record that can be read. Its outputs could make the file larger than the
  4 MB every reader stops at, and the run then showed no result, no merge request and no Ship. Long outputs are now
  shortened in the middle until the record fits.
- About 300 tests that need only this repository moved here from llm-ide: the Factory and its template, the run manager,
  the model, lint baselines, the issue trail and custom Auto Task runs. loop-kit's own CI now sees a fault in them.
- A packed version no longer holds compiled files of modules that were removed. A test loads every entry the packages
  publish in plain Node, and checks that the three versions match.
- Core: `run-manager.ts`, `runner.ts`, `factory.ts` and `factory-template.ts` keep their main job; types, budget, worktree
  preparation, run records, progress, agent text, work items and the template parser are files of their own. Every export
  stays where it was.
- Core: `stage-exec.ts` (1300 lines) is split by what a stage does: shell runs, agent calls, repair, lint, run-checks,
  maps, the refactor batch and the run's notes. Its exports stay where they were.
- Core: one `ensureDir`, one "not there" test (`isNotFound` in `kit/host-error`), one list of the loop's own files and one
  agent-call grace time, which the Auto Tasks package now reads from the core.
- Core: how a run ended is kept for at most 200 runs. Runs that no phone command had started were never dropped.
- Core: a project with a `go.mod` or a `Cargo.toml` gets `go test ./...` or `cargo test` as its test command. The test
  map already knew them, but a new loop said that no test command was found.
- Core: `*.spec.tsx`, `*.test.jsx`, `*.spec.mjs` and the other JavaScript and TypeScript test names count as test files.
  An agent could change such a test beside its source to make the suite pass, and the test map listed it as a source
  without tests.
- Core: a run that ends in the middle of a round (Stop, a halt, the cost ceiling, the time budget, a pause that timed
  out) keeps the steps of that round in its history. They were missing from the record's `iterations`.
- Core: paused time never counts toward a run's wall-clock budget. After a pause longer than the budget, every later
  step got one second and failed, and a run of several passes or steps ended as "wall-clock budget reached".
- Autotasks: the package's entry exports the run-output helpers too.
- Autotasks: one damaged row in the stored custom tasks no longer makes every later save fail in silence, and
  `saveCustomTasks` returns false when the storage refused the tasks.
- Autotasks: a schedule is described only when its time is one plain time. `0 * * * 1` was shown as "Every hour" and
  `*/5 9 * * 1-5` as "Weekdays at 09:*/5"; `30 9 * * *` now reads "Every day at 09:30".
- Autotasks: a busy project no longer pushes the custom-task history of every other project out of the list. Each
  project keeps its newest 50 runs and the others together 150, as was meant.
- Core: a project's run history no longer grows for ever. When the month's index drops its oldest run, that run's record
  goes to the Trash too, and so do the code maps of a loop's older runs once their worktree is gone. Deleting a run also
  removes its maps.
- Core: the test map counts the unit tests a Rust file keeps in itself, and a Rust test file is not a source to test.
  graph-kit's code graph now holds Rust, so every Rust function would have been listed as untested.
- Core: a run's record keeps the lines added and removed per file (`diffSummary.stats`), so a report can show before
  and after when the worktree is gone.
- Core: a Factory run for an issue starts from the provider's newest base branch, not from the local clone, which may be
  behind. A run cut from an old clone opened an MR that already conflicted, and each automatic redo did the same.
- Core: Refactor apply's batch is read from the reply's last line that starts with `Applied:`. A mention of an older
  batch could make the loop restore the worktree and remove the applied code.
- Core: a bracket inside a string no longer cuts a Python signature short in the lost-names list, which hid a dropped
  argument.
- Core: the lost-names list counts a JS/TS name that lost its `export` as lost, and no longer lists a name that another
  definition on an unchanged line still holds.
- Core: a call cut short by the run's cost limit (`COST_LIMIT` from the core) ends the run as "cost ceiling reached during
  this step", like the limit reached between two steps, not as a failed agent call.
- Core: `Covered: <path> — none (reason)` from the test writer counts as "no test written", not as a claim that the test
  file exists.
- Core: the Test loop's summary counts a step that another step's run finished and the map check confirmed. It said
  "0 steps done" for a run that had written and passed a test.
- Core: a finished run tells its host the files its branch changed (read after the ship for a Factory run), or that they
  are not known.
- Autotasks: custom tasks have no mode. They run read-only, wait up to 30 minutes and keep their full output for the
  newest six runs. A row saved in the old Implement mode loads disabled.
- Autotasks: after a call that did not return (Stop, time-out, lost connection) nothing is reverted, because the changed
  files may be the user's own; the result names them.
- Core: the Refactoring loop counts files over 500 lines from the graph's file nodes (`metadata.loc`), not only the old
  `files[]` shape, so `GRAPH.md` lists them and the graph check sees a split. A refactor fails only when it leaves more
  files over 500 lines and more lines over the limit; test and generated files are left out. A graph with no line counts
  reads as unknown, never as 0 lines, and is not compared.
- Core: a failed graph snapshot ends the run at once. The loop used to pay for AI repairs, but no edit to the project
  can repair a graph the tool got wrong.
- Core: an AI repair in a Refactoring loop is told to keep public names, signatures and return types, and to follow the
  project's rules. A repair of an import cycle once changed what a public method returns.
- Core: a loop has its own file size limit (`maxFileLines`, default 500, 200 to 5000). The graph check, `GRAPH.md`,
  `RULES.md`, the planner's prompt and the Test loop's step plan all use it. A default loop added back on load takes the
  value the project already uses.
- Core: Refactor Conform and the step review of a refactor batch get a list of the public names and Python signatures the
  batch took from the callers of a file. A plan can no longer allow such a change by describing it; only a rule or the
  loop's goal can.
- Core: a refactor batch that is skipped leaves no code behind, and one that changed no file counts as skipped instead of
  failing the step.
- Core: an Input path that is a file is refused with "is not a folder", and says how to work on one file.
- Autotasks: removed the folder and skill picker helpers (`folders.ts`, `skills.ts`). No Auto Task reads an input folder, an
  output folder or a skill, and llm-ide no longer shows those settings.
- Core: Refactor Conform gets the diff of the batch just applied and may fix only its added lines. Changing code in a file the
  batch did not touch undoes Conform's changes and fails the step; Conform then runs again and is
  told why, with no repair agent. A batch that changed no code skips it.
- Core: a passed run files the pytest tests that failed and recovered in it as suggested regression checks
  (`regression-proposals.ts`), in the self-improvement inbox; a person accepts or dismisses each.
- Core: a test ledger reads coloured test output; ANSI codes hid the results before.
- Core: a Python, TypeScript or JavaScript file counts as tested by name only when a test imports it or names its path. A
  word that happened to match the file's name was enough before.
- Core: the Test plan leaves out `examples/` folders and `setup.py`, and a run with no step to do says how many steps are
  blocked and how many files are too big to test.
- Core: an empty Regression run says there was nothing to re-check instead of only "passed".
- Core: a Factory review report with no readable verdict runs Review again; it paid for a repair agent before.
- Core: `Steps needed` answers written as a list, in bold or in brackets are read.
- Core: Doc Check fails when a page listed in INDEX.md is missing, or when INDEX.md lists no page. Plan area files are held to
  the line limit. A repair of a check on `llm-doc/` files may write only there.
- Core: Structure Index, Plan Director, Doc Index and Doc Writer run once per run; a repair no longer pays for them again.
- Core: in a split project (repository under `code/`) the plan steps read the project's own `llm-doc/plans`.
- Core: a loop whose blocking steps are all skills gets a warning that nothing checks the result.
- Core: the self-improvement review sees why runs failed: the summary, the failed step's output and the findings sent back.
- Core: the run archive's README has real line breaks.
- Core: the Test and Refactoring goals no longer promise a fault per failure or a lower graph counter, which nothing did.
  The refactor test prompt asks for a recorded literal output instead of a second run of the same code (revision 6).
- Core: a timed-out or cut-off agent call keeps the spend the core reported on its 504. The stage, repair (including an
  undone protected write) and step-review results merge that usage, so the run's cost, ceiling and issue summary no longer
  omit the failed call.
- Core: the run log prints each stage's `$ <name>` line before the stage runs, so a long agent step is visible while it
  is still in progress.
- Core: a Factory run whose first Implement changed no code no longer ends at Verify as passed ("No change needed"). It
  goes on to Review; Test gaps and Doc review are skipped while the run has changed no code.
- Core: Plan's "Steps needed" answers are read only from the last `## Steps needed` section; a matching line anywhere
  in PLAN.md, such as quoted issue text, decided before.
- Core: a Stop after Plan's no-change finding ends the run as cancelled; the issue was commented on and closed.
- Core: `matchesAnyGlob` honours `!` exemptions as `isProtectedPath` does; an exempted path was flagged for Factory
  test-writing steps.
- Core: `closeNoChangeIssue` takes `{ commented }`, so a retried close does not post the finding again.
- Core: text for an issue comment, title or body is cut by code point; a cut inside an emoji made the host refuse it.
- Core: Stop during the last step ends the run as cancelled, also when that step is advisory; it ended as passed and shipped.
- Core: globs in protected paths and scopes accept `{a,b}` and `[abc]`, which matched nothing before. The default
  protected list covers every `jest.config`, `vitest.config`, `playwright.config` and `conftest.py`.
- Core: a Factory step that writes code is judged on the loop's extra protected globs, its scope and the Loop's own data.
- Core: Regression fails when the faults folder cannot be read; it passed with nothing checked. A missing folder is still fine.
- Kit: an Anthropic key with `_` in its body is redacted.
- Core: Factory reviewers (Review and step reviews) are told that no step can edit CI files, so a finding that needs
  a CI change is `[decision]` (`CI_DECISION_NOTE`); a blocking one sent Implement into a protected file and stopped the run.
- Core: Factory steps that write code or tests can run the loop's own checks while they work (`serveChecks`,
  `checkChannel` on the agent-run body; core API 181). The host still runs only the approved Verify steps.
- Core: in a Factory run, a step after Verify that writes files (Test gaps, Doc review) makes the Verify steps run
  again (`reverifyAfterWrites`); a fix round sent back by a review that changes no files stops for the person.
- Core: Factory Review and step reviews run on the `review` model routing role (`skillRole`; core API 180).
- Core: Factory stages are told the Verify command (`factoryStageNotes`); a step review is pointed at TASK.md and
  PLAN.md; round findings go to `.factory/FINDINGS.md` (never PLAN.md) and a fix round gets only the latest one.
- Core: the run log shows each step review's verdict (`stepReviewLogLine`); step review counts say how many
  approvals came after changes; step comments say "round N", and TASK.md names an issue as `owner/repo#N`.
- Core: the Loop schedule (`loop-schedule.ts`, `schedule-tick.ts`) is removed; hosts schedule work through Auto Tasks.
- Core: `startRefusal` refuses a task on a loop with no enabled AI step (`takesTask`), so a run is no longer "passed" after ignoring it.
- Core: a run with the issue trail off no longer logs "issue trail: no issue"; the "(see the line above)" hint is gone.
- Generator: `validateLoopSpec(spec, { allowedVerify })` now treats the spec as untrusted input. It never throws,
  checks every field's type, the stage `kind` and `gate` enums, slug ids, read-only plan and review stages, bounded
  whole-number limits and unknown fields, and accepts a `verify` command only when it is the host's own test command.
- Every package builds `dist/` on `npm pack`/`npm publish` (`prepack`).
- README: how `dist/` is built, and what "pure core" does and does not promise.

## [0.7.0] - 2026-12-10

- Build `dist/` JavaScript and declarations for every package.
- Publishable package metadata (`files`, public packages) and dist exports.
- Autotasks now consumes the compiled core package.

## [0.6.1] - 2026-12-10

- Document workspace test commands and source-package consumption.
- Export the core's public module entry points for host consumers.
- Declare Node 22+ for every package.

## [0.6.0] - 2026-12-10

- Converted the repository to an npm workspace.
- `@dnsmalla/loop-kit-autotasks` now depends on `@dnsmalla/loop-kit-core` and imports its package subpaths.
- CI installs and tests the workspace from one root lockfile.

## [0.5.1] - 2026-12-10

- Align package versions with the repository release.
- CI now watches and tests every package under `packages/`.
- Document the Auto Tasks and generator packages.

## [0.5.0] - 2026-12-09

- Added `packages/generator`: host-neutral Loop specifications, a professional baseline process and validation.

## [0.4.0] - 2026-12-09

- Added `packages/autotasks`: cron, due rules, schedules, run planning, read-only policy and usage limits.
- Added the Auto Tasks package to loop-kit CI.

## [0.3.0] - 2026-12-09

- loop-kit is now a domain library; the Loop and Auto Tasks screens live in the host app.
- `packages/core` remains the standalone Loop core.

## [0.2.0] - 2026-12-09

- Added `packages/core`, a standalone pure Loop core with its own tests, typecheck and CI.
- Added local host contracts and generated-data copies so core tests run without llm-ide.
- llm-ide now consumes the core through thin re-export shims; the source lives only in `packages/core`.

## [0.1.0] - 2026-12-09

- Extracted the Loop module from `llm-ide` into `loop-kit`, preserving its git history.
- Added the Loop repository boundary and roadmap.
- The llm-ide desktop consumes this repository as the `ui/screens/loop` submodule.
