import type { Operations } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { Problem } from "@runvo/core";
import { box } from "./box";

type Write = "project.footer.dismiss" | "tool.save" | "tool.sign_in" | "tool.accept" | "tool.test" | "tool.switch_off" | "tool.delete";

export function openTools(client: Client) {
  const logins = client.watch("tool.list", {});
  const projects = client.watch("project.list", {});
  let problems: Problem[] = [];
  let busy = false;
  const read = () => ({ logins: logins.now(), projects: projects.now(), problems, busy });
  const state = box(read());
  const update = () => state.set(read());
  const stops = [logins.changed(update), projects.changed(update)];

  return {
    now: state.now,
    changed: state.changed,
    async write<A extends Write>(action: A, input: Operations[A]["in"]) {
      busy = true;
      problems = [];
      update();
      try {
        const result = await client.call(action, input);
        if (!result.ok) problems = result.problems;
        return result;
      } finally {
        busy = false;
        update();
      }
    },
    close() {
      for (const stop of stops) stop();
      logins.close();
      projects.close();
    },
  };
}
