import type { About } from "@runvo/api";
import { ok, refuse } from "@runvo/core";
import type { Ports } from "@runvo/ports";
import type { System } from "../interfaces";

const LIMIT = 3000;
const AGENTS = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

/** The versions of everything that runs. Keep a good answer and retry when a caller waits for one after a failure. */
export function aboutRunvo({
  store,
  backend,
  about,
  clock,
}: Pick<Ports, "store" | "backend" | "about" | "clock">): System["system.about"] {
  type Answer = Awaited<ReturnType<typeof backend.versions>> | { unknown: string };
  let asked: Promise<Answer> | undefined;
  let retryAt = 0;
  let answer: Answer = { unknown: "asking the runner" };
  async function ask(): Promise<Answer> {
    const late = Promise.withResolvers<Answer>();
    const timer = setTimeout(
      () => late.resolve({ unknown: "the runner didn't answer in time" }),
      LIMIT,
    );
    try {
      return await Promise.race([backend.versions(), late.promise]);
    } catch {
      return { unknown: "the runner didn't answer, or is too old to say it" };
    } finally {
      clearTimeout(timer);
    }
  }
  return async (_who, { wait = true }) => {
    if (!about) return refuse("unavailable", "This server doesn't know its version.");
    if (wait && retryAt > 0 && clock.now() >= retryAt) {
      retryAt = 0;
      asked = undefined;
    }
    asked ??= ask().then((result) => {
      const commit = about.build.commit;
      const incomplete =
        "unknown" in result ||
        !result.proxy ||
        "unknown" in result.proxy ||
        (commit && (result.runner.commit !== commit || result.proxy.commit !== commit));
      retryAt = incomplete ? clock.now() + 5_000 : 0;
      answer = result;
      store.change((tx) =>
        tx.events.add({ at: clock.now(), about: {}, is: "changed", data: { what: "system" } }),
      );
      return result;
    });
    const seen = wait ? await asked : answer;
    const told = "unknown" in seen ? undefined : seen;
    const unknown = "unknown" in seen ? seen : { unknown: "the runner didn't say it" };
    const added = store
      .read((tx) => tx.table("tool_definitions").find())
      .map(({ id, digest }) => ({
        name: id,
        image: digest,
        version: { unknown: "this image has no verified version" },
      }));
    const result: About = {
      ...(about.updatedAt !== undefined && { updatedAt: about.updatedAt }),
      parts: {
        server: {
          ...about.build,
          ...(about.updatedAt !== undefined && { updatedAt: about.updatedAt }),
        },
        runner: told?.runner ?? unknown,
        proxy: told?.proxy ?? unknown,
      },
      schema: about.schema,
      agents: Object.entries(AGENTS).map(([cli, name]) => ({
        name,
        version: told?.agents[cli] ?? unknown,
      })),
      tools: (["gh", "glab"] as const).map((name) => ({
        name,
        ...(told?.tools[name] ?? { version: unknown }),
      })),
      added: added.sort((a, b) => a.name.localeCompare(b.name)),
      underneath: [
        { name: "Bun", version: { version: about.bun } },
        { name: "SQLite", version: { version: about.sqlite } },
        { name: "Docker engine", version: told?.docker ?? unknown },
        { name: "Tailscale", version: told?.tailscale ?? unknown },
        { name: "System", version: { version: about.system } },
        { name: "Processor", version: { version: about.processor } },
      ],
    };
    return ok(result);
  };
}
