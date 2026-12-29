# @dnsmalla/loop-kit-autotasks

Auto Tasks without a screen: when a task is due, whether it may run, what one run does and what is kept of it.
It has no React and no host imports.

| Job | File |
| --- | --- |
| Five-field cron: validate, describe, next time | `cron.ts` |
| Which tasks are due this minute, each once | `due.ts` |
| The user's own tasks: store, validate, edit | `custom.ts`, `prompt-templates.ts` |
| One run of such a task: read-only, its writes undone | `run-custom.ts`, `read-only.ts` |
| Run history and kept output | `custom-schedule.ts`, `run-output.ts` |
| One task at a time, and Stop | `lock.ts`, `scheduled-run.ts` |
| Model limits before a run | `usage.ts` |

```ts
import { createCustomTask, saveCustomTasks, validateCustomTask } from "@dnsmalla/loop-kit-autotasks";

const draft = { name: "Weekly summary", prompt: "Summarise this week's commits.", cron: "0 9 * * 1" };
const problem = validateCustomTask(draft);       // null when it can be saved
const task = createCustomTask("/path/to/project", draft);
const saved = saveCustomTasks([task], "/path/to/project", storage); // false: the storage refused it
```

- `storage` is anything with the browser's `Storage` methods. It defaults to `globalThis.localStorage`.
- The package does not start a timer. The host calls `takeDueAutoTasks` once a minute and runs what comes back.
- The lock and the scheduled run are per process: load one copy of the package.
