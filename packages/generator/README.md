# @dnsmalla/loop-kit-generator

Makes a Loop specification from a goal and checks one that came from anywhere else. It has no dependencies.

```ts
import { generateLoop, validateLoopSpec } from "@dnsmalla/loop-kit-generator";

const spec = generateLoop({ id: "fix-login", goal: "Fix the login redirect", testCommand: "npm test" });
const issues = validateLoopSpec(spec, { allowedVerify: "npm test" }); // [] = valid
```

- `generateLoop` always gives the same six stages for the same input: intake, plan, implement, test, review, ship.
- `validateLoopSpec` treats the spec as untrusted, because it is often model output. It never throws and answers with a
  list of `{ path, message }`. A stage may only run the command given as `allowedVerify`; without it, no command at all.
