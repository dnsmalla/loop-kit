# loop-kit

The Loop subsystem of [LLM-IDE](https://github.com/dnsmalla/llm-ide), managed as its own repository.

This first extraction moves the complete Loop module out of the application repository while keeping the
application path stable (`ui/screens/loop`). The module still uses the host's shell, Factory, Controller and shared
UI kit today. Decoupling those host seams is deliberate follow-up work inside this repository, not a reason to
keep Loop coupled to the app repository.

## Layout

```text
packages/core/     # standalone pure Loop core, its tests and CI
```


| Path | What it owns |
|---|---|
| `native/` | Loop runner, stages, checks, approvals, worktrees and run records |
| `native/*-host.ts`, `native/*-wiring.ts` | The application seam; later replaced by an injected host adapter |
| `tests/` | Loop core, UI-model and end-to-end tests |
| `LoopScreen.tsx`, `native/NativeLoopScreen.tsx` | The Loop view |

## Contract

- Pure Loop logic lives in `native/**/*.ts`, excluding `.tsx`, generated files and `-host.ts` / `-wiring.ts`.
- `tests/loop-core-boundary.test.mjs` enforces that core code does not grow imports into the rest of the desktop UI.
- Host-only concerns stay in `*-host.ts` / `*-wiring.ts`.
- Loop prompts, templates and run contracts are versioned with Loop.

## Running tests

The pure core is standalone:

```bash
cd packages/core
npm ci
npm test
npm run typecheck
```

The host UI tests still run from the llm-ide checkout, where this repository is mounted at `ui/screens/loop`.
The LLM-IDE CI initializes this submodule before the desktop suite.

## Roadmap

1. **Host seam** — define a `LoopHost` interface for fs, host, project store, bus, notifications, Factory and
   Controller. Make the screen depend on the interface, not UI modules.
2. **Standalone package** — add the package metadata, typecheck and tests that run without llm-ide.
3. **Core-only package** — expose the runner/contracts as a reusable package.
4. **Host adapters** — move the Rust runner/approval command surface here only when the app can consume it as a
   versioned host plugin.
