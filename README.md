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

## Running tests

```bash
cd packages/core
npm ci
npm test
npm run typecheck
```

## Boundary

- No imports from a host application.
- No React, Tauri or browser transport in the core.
- The core exposes structured Loop specifications, run requests, events and records.
- Generated task/template data is synced from the host schema by the host generator, but the core never imports
  the host task registry.

## Roadmap

1. `packages/contracts` — versioned Loop and Auto Task schemas.
2. `packages/settings` — defaults, templates and validation.
3. `packages/catalog` — a versioned professional loop catalog.
4. Optional host-agnostic UI only after a `LoopHost` contract exists.
