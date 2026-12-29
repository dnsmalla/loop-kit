# loop-kit

The Loop domain library for [LLM-IDE](https://github.com/dnsmalla/llm-ide), reusable by any host.

`loop-kit` owns how a Loop is described, generated, validated and run. It does **not** own app screens,
Tauri commands, Factory/Controller UI or host-specific plumbing. Those live in the host that composes it.

## Layout

```text
packages/core/       pure Loop runner, stages, checks, records and contracts
packages/autotasks/  cron, due, schedules, run planning and read-only policy
packages/generator/  LoopSpec, professional baseline generation and validation
```

The llm-ide desktop keeps its Loop and Auto Tasks screens in `ui/screens/` and consumes
`packages/core`, `packages/autotasks` and `packages/generator`.
The host adapter supplies filesystem, agent, git, approvals, project and event capabilities.

Each package exports compiled `dist/` JavaScript and declarations. `dist/` is not committed: `npm run build` (run
by `npm test`, and by `npm pack`/`npm publish` through each package's `prepack`) creates it. llm-ide imports the
TypeScript sources through its workspace and builds `dist/` in `make loopkit-install`.

## Using it

```ts
import { loadLoops } from "@dnsmalla/loop-kit-core/store";
import { describeCron, nextFireAfter } from "@dnsmalla/loop-kit-autotasks";
import { generateLoop, validateLoopSpec } from "@dnsmalla/loop-kit-generator";
```

Node 22 or newer. Each package's README says what is in it: [core](packages/core/README.md),
[autotasks](packages/autotasks/README.md), [generator](packages/generator/README.md).

## Working on it

```bash
npm ci
npm test
npm run typecheck
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the rules for a change and the steps of a release.

## Boundary

- No imports from a host application.
- No React, Tauri or browser transport in the core. It is DOM-free but not stateless: a few modules read
  `globalThis.localStorage` when present (guarded, so Node is safe), and the run manager and the Auto
  Task lock are per-process singletons, so a host must load one copy of each package (src or dist, not both).
- The core exposes structured Loop specifications, run requests, events and records.
- Generated task/template data is synced from the host schema by the host generator, but the core never imports
  the host task registry.

## Roadmap

1. `packages/contracts` — versioned Loop and Auto Task schemas.
2. `packages/settings` — defaults, templates and validation.
3. `packages/catalog` — a versioned professional loop catalog.
4. Optional host-agnostic UI only after a `LoopHost` contract exists.

## Licence

MIT, see [LICENSE](LICENSE).
