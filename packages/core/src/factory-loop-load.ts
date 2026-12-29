// The project's Factory loop, read or created for a run: loop.json, the project's template and the detected commands.
import type { FsApi } from "./types/fs.ts";
import { persistEnsuredDefaults } from "./defaults-save.ts";
import { detectProjectStructureCommand, detectProjectTestCommand } from "./environment.ts";
import { isFactoryLoop, withDetectedStructure, withDetectedVerify } from "./factory.ts";
import { TEMPLATE_FILE, applyTemplate, droppedMessage, formatFactoryTemplate, parseFactoryTemplate, readTemplateFile, sameLoop, templateFromLoop, templateProblemMessage, upgradeOldDefault, writeTemplateIfMissing, type FactoryTemplate } from "./factory-template.ts";
import type { LoopDefinition } from "./model.ts";
import { loadLoops, saveLoops } from "./store.ts";
import { initialProjectStore } from "./templates.ts";

/** The project's Factory loop. It is a default loop: a project whose Loop page was never opened gets it (and loop.json) written here. */
async function ensureFactoryLoop(fs: FsApi): Promise<LoopDefinition | null> {
  let r = await loadLoops(fs);
  if (r.kind === "corrupt") return null;
  const env = await detectProjectTestCommand(fs).catch(() => null);
  const command = env?.command ?? null;
  // The install command matches the project's lockfile (npm ci / pnpm / yarn / npm install).
  const setup = env?.setup ?? null;
  if (r.kind === "missing") {
    const store = initialProjectStore(command, undefined, setup);
    r = { kind: "ok", store, hash: (await saveLoops(fs, store, null)).hash };
  } else {
    const ensured = await persistEnsuredDefaults(fs, r, command, undefined, setup);
    // An unsaved Factory loop cannot be approved or run by the host, which reads loop.json.
    if (ensured.error !== null) throw new Error(`The Factory loop could not be added to system/loop.json (${ensured.error}); the run did not start.`);
    r = ensured.load;
  }
  if (r.kind !== "ok") return null;
  const found = r.store.loops.find(isFactoryLoop) ?? null;
  if (!found) return null;
  // The project's template decides the steps. A project without one gets it written from its current loop (an
  // unedited loop of the previous default moves to the current default).
  const structure = (await detectProjectStructureCommand(fs).catch(() => null))?.command ?? null;
  const file = await readTemplateFile(fs);
  let template: FactoryTemplate;
  if (file.kind === "ok") {
    if (!file.parse.ok) throw new Error(templateProblemMessage(file.parse.errors));
    template = file.parse.template;
  } else {
    const migrated = templateFromLoop(withDetectedVerify(found, command).loop);
    template = upgradeOldDefault(migrated.template) ?? migrated.template;
    await writeTemplateIfMissing(fs, template);
    // Nothing is dropped silently: this run stops once so the person sees what changed; the next run uses the file.
    if (migrated.dropped.length > 0) throw new Error(droppedMessage(migrated.dropped));
    const check = parseFactoryTemplate(formatFactoryTemplate(template));
    if (!check.ok) throw new Error(templateProblemMessage(check.errors));
  }
  const templated = applyTemplate(found, template, command, structure);
  const fromTemplate = !sameLoop(templated, found);
  // An existing Factory loop saved before detection existed can have an empty Verify command. Fill it once,
  // persist it, and let the run continue instead of sending the user to the Loop page.
  const verified = withDetectedVerify(templated, command);
  const repaired = withDetectedStructure(verified.loop, structure);
  if (!fromTemplate && !verified.changed && !repaired.changed) return repaired.loop;
  const store = { ...r.store, loops: r.store.loops.map((l) => (l.id === repaired.loop.id ? repaired.loop : l)) };
  try {
    await saveLoops(fs, store, r.hash);
  } catch (e) {
    // The host approves and runs loop.json, so template steps that could not be saved must not run as the old ones.
    if (fromTemplate) throw new Error(`system/loop.json could not be updated from ${TEMPLATE_FILE} (${e instanceof Error ? e.message : String(e)}); the run did not start.`);
  }
  return repaired.loop;
}

let ensuring: Promise<unknown> = Promise.resolve();
/** `ensureFactoryLoop`, one call at a time: runs that start together would each add the loop and the later write would conflict. */
export function loadOrCreateFactoryLoop(fs: FsApi): Promise<LoopDefinition | null> {
  const next = ensuring.then(() => ensureFactoryLoop(fs));
  ensuring = next.catch(() => undefined);
  return next;
}
