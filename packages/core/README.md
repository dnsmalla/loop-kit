# @dnsmalla/loop-kit-core

The pure Loop core: runner, stages, checks, run records, templates and contracts. It has no React and no host
imports.

## Where things are (`src/`)

| Job | Start here |
| --- | --- |
| The shape of a loop, reading and saving `system/loop.json` | `model.ts`, `store.ts`, `defaults.ts`, `templates.ts` |
| Running a loop: rounds, repair, budget, pause | `runner.ts`, `runner-types.ts`, `run-budget.ts` |
| Running one stage | `stage-exec.ts`, then `stage-shell.ts`, `stage-agent.ts`, `stage-repair.ts`, `stage-lint.ts`, `stage-checks.ts`, `stage-maps.ts` |
| What an agent may change | `protected.ts`, `stage-guard.ts`, `agent-call.ts` |
| Live runs, their queue and records | `run-manager.ts`, `run-manager-loop.ts`, `run-prepare.ts`, `run-record.ts`, `history.ts`, `pending-records.ts` |
| The Factory: one work item from intake to review | `factory.ts`, `factory-text.ts`, `factory-work-items.ts`, `factory-template.ts` |
| The Test and Refactoring loops | `step-driver.ts`, `test-steps.ts`, `testmap.ts`, `test-plan.ts`, `refactor-batches.ts`, `codegraph.ts` |
| Reviews and what follows them | `review.ts`, `step-review-exec.ts`, `loopback.ts` |
| A run's branch, worktree and merge request | `worktree-run.ts`, `loop-branch.ts`, `ship-model.ts` |
| Improvement proposals from past runs | `improve/` |
| Small shared helpers, host contracts | `kit/`, `types/` |

## Entry points

`@dnsmalla/loop-kit-core` exports the whole core. The subpaths in `package.json` (`/model`, `/store`, `/runner`,
`/run-manager`, `/stage-exec`, …) load one part. Any other path is internal.

## Generated files

`*.generated.ts`, `src/generated/` and `schema/tasks` come from llm-ide's `scripts/gen-task-registry.mjs`, which writes
the app copies and these copies together. Do not edit them here.
