# Working on loop-kit

## Before a commit

```bash
npm ci               # once
npm test             # builds dist/, then runs every package's tests
npm run typecheck    # unused code and missing returns are errors
```

One package only: `npm test --workspace @dnsmalla/loop-kit-core`. Autotasks reads the core from its `dist/`, so run
`npm run build` after a change to the core.

## Rules for a change

- **No host code.** Nothing here imports a host application, React or Tauri. What a module needs from outside comes in
  as a parameter (`RunnerDeps`, `RunManagerDeps`, `FsApi`), so a test can pass a fake.
- **Untrusted text stays data.** Issue text, diffs, model replies and stored files are decoded or fenced before use
  (`kit/decode.ts`, `factory-text.ts`).
- **A fault gets a test that fails without the fix.**
- **A file does one job.** Near 500 lines, look for a second job to move out. Keep the old export (`export { x } from`),
  because hosts import these modules by name. `run-manager.ts` and `runner.ts` are longer on purpose: the first holds one
  shared state, the second is one loop.
- **Do not edit generated files** (`*.generated.ts`, `packages/core/schema/`). llm-ide writes them with
  `scripts/gen-task-registry.mjs` from its own `schema/tasks`.
- Commits follow Conventional Commits, one concern each, with the package as scope: `fix(core): …`. Say what changed for
  the user under `## [Unreleased]` in `CHANGELOG.md`.

## Release

The three packages share one version.

1. Set the new version in the root `package.json`, in the three `packages/*/package.json`, and in autotasks' dependency
   on the core. Run `npm install` so the lockfile follows. A test fails when they differ.
2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [X.Y.Z]` with the date and open a new empty `Unreleased`.
3. Run `npm test` and `npm run typecheck`, and commit.
4. In llm-ide, `make loopkit-bump TAG=X.Y.Z YES=1 COMMIT=1` pushes loop-kit, moves the pin and pushes the tag. Try it
   first with `DRY_RUN=1`.
