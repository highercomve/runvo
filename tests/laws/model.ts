// `bun tests/laws/model.ts <model> <setup, or all> [rule left out]`: tries every order of events. Prints what is broken, or nothing.
import { join } from "node:path";

const [name = "", setup = "all", without] = process.argv.slice(2);
const folder = join(import.meta.dir, "../../plan/model");
const { check } = await import(join(folder, "checker.ts"));
const { model, RULES, SETUPS, MODES } = await import(join(folder, `${name}.model.ts`));
if (without && !(without in RULES)) throw new Error(`${name} has no rule ${without}`);
const rules = without ? { ...RULES, [without]: false } : RULES;
/** Small setups first, so that a missing rule is noticed soon. */
const makers: Record<string, (() => unknown)[]> = {
  run: [() => model(3, 2, rules)],
  agent: [1, 3, 0, 2].map((i) => () => model(SETUPS[i], rules)),
  files: [2, 1, 0, 3].map((i) => () => model(SETUPS[i], rules)),
  group: (SETUPS ?? []).map((setup: unknown) => () => model(setup, 3, rules)),
  queue: (MODES ?? []).map((mode: unknown) => () => model(mode, 3, 3, rules)),
  knowledge: [() => model(3, 6, rules)],
};
const all = makers[name] ?? [];
for (const make of setup === "all" ? all : all.slice(Number(setup), Number(setup) + 1)) {
  const { broken, notReached } = check(make());
  if (broken || notReached.length) {
    console.log(broken?.rule ?? `never reached: ${notReached}`);
    break;
  }
}
