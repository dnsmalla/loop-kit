# @dnsmalla/loop-kit-core

The pure Loop core: runner, stages, checks, run records, templates and contracts. It has no React and no host
imports.

## Test

```bash
npm ci
npm test
npm run typecheck
```

The package owns its generated Loop catalog copies and its small host contracts (`src/types`). `schema/tasks` and
the generated files are synced from llm-ide by `scripts/gen-task-registry.mjs`, which writes both the app copies
and these package copies.

## Boundary

- Only relative imports inside `src/` are allowed.
- Host/UI code stays outside this package.
- The llm-ide desktop consumes the core through thin re-export shims at `ui/screens/loop/native`.
