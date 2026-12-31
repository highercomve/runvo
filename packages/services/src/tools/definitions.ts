import {
  type Action,
  builtInTool,
  type Caller,
  type ExecutionId,
  id,
  ok,
  refuse,
  type SavedTool,
  toolDefinition,
  toolDigest,
} from "@runvo/core";
import type { Ports, Row, Tx } from "@runvo/ports";
import type { Tools } from "../interfaces";
import { sendAllowedImages } from "../pipelines";
import { unfinishedRuns } from "../runs/change";
import { changed } from "../system";

type Actions =
  | "tool.definitions"
  | "tool.names"
  | "tool.prepare"
  | "tool.install"
  | "tool.enable"
  | "tool.remove";

export const toolImageCheckPrefix = "tool_image_check:";

export function toolDefinitions(
  { store, backend, clock }: Pick<Ports, "store" | "backend" | "clock">,
  paused: () => boolean,
  removeLogins: (tx: Tx, who: Caller, tool: string) => void,
): Pick<Tools, Actions | "prepared"> {
  const pending = new Map<string, { ticket: ExecutionId; previous?: SavedTool; next: SavedTool }>();
  const audit = (tx: Tx, who: Caller, action: Action, about: string, allowed = true) => {
    tx.table("audit").add({
      id: clock.newId(),
      at: clock.now(),
      by: who.actor,
      entry: who.entry,
      ...(who.key && { key: who.key.name }),
      action,
      about,
      allowed,
    });
    changed(tx, clock.now(), "tools", who.actor);
  };

  const sync = (tx: Tx) =>
    tx.jobs.add({ key: `allow_tool_images:${clock.newId()}`, job: { do: "allow_tool_images" } });

  const missing = () =>
    refuse("not_found", "There is no such custom tool. gh and glab are built in.");
  return {
    prepared(tool, ticket) {
      const checked = pending.get(tool);
      return checked?.ticket === ticket ? checked.next : undefined;
    },
    async "tool.names"() {
      return ok(
        store.read((tx) => [
          ...builtInTool.options,
          ...tx
            .table("tool_definitions")
            .find()
            .map(({ id }) => id),
        ]),
      );
    },
    async "tool.definitions"(_who, { pending: requested }) {
      if (requested) {
        const check = pending.get(requested.tool);
        return check?.ticket === requested.ticket
          ? ok([check.next])
          : refuse("changed_meanwhile", "This image check expired. Check the image again.");
      }
      return ok(store.read((tx) => tx.table("tool_definitions").find()));
    },
    async "tool.prepare"(who, input) {
      if (paused()) return refuse("paused", "Tool images can't be checked during maintenance.");
      const parsed = toolDefinition.safeParse(input);
      if (!parsed.success)
        return refuse("invalid", parsed.error.issues[0]?.message ?? "Check the definition.");
      const definition = parsed.data;
      const previous = store.read((tx) => tx.table("tool_definitions").get(definition.id));
      const ticket = id<"execution">().parse(clock.newId());
      const key = toolImageCheckPrefix + ticket;
      store.change((tx) => tx.table("settings").add({ id: key, value: ticket }));
      let answer: Awaited<ReturnType<typeof backend.prepare_image>>;
      try {
        answer = await backend.prepare_image(definition.image, definition.commands, ticket);
      } catch (error) {
        store.change((tx) =>
          tx.jobs.add({
            key: "end_tool_check:" + ticket,
            job: { do: "end_tool_check", execution: ticket },
          }),
        );
        throw error;
      }
      const stopped = store.change((tx) => {
        const stopped = !tx.table("settings").get(key);
        tx.table("settings").remove(key);
        audit(tx, who, "tool.prepare", definition.id, answer.ok && !stopped);
        return stopped;
      });
      if (stopped) return refuse("unavailable", "The image check was stopped.");
      if (!answer.ok) return answer;
      const digest = toolDigest.safeParse(answer.value.digest).data;
      if (!digest) return refuse("unavailable", "The runner did not return an image digest.");
      if (pending.size >= 32) {
        const oldest = pending.keys().next().value;
        if (oldest) pending.delete(oldest);
      }
      pending.set(definition.id, {
        ticket,
        previous,
        next: { ...definition, digest, enabled: previous?.enabled ?? true },
      });
      return ok({
        ticket,
        previous: previous?.digest,
        digest,
        ...(who.key?.may === "use_everything" && {
          url: `/agents/tools?tool=${definition.id}&ticket=${ticket}`,
        }),
      });
    },
    async "tool.install"(who, { tool, ticket }) {
      if (paused()) return refuse("paused", "Tool images can't be approved during maintenance.");
      const checked = pending.get(tool);
      if (!checked || checked.ticket !== ticket)
        return refuse("changed_meanwhile", "Check this image again before approving it.");
      const result = store.change((tx) => {
        const tools = tx.table("tool_definitions");
        const current = tools.get(tool);
        if (JSON.stringify(current) !== JSON.stringify(checked.previous))
          return refuse("changed_meanwhile", "This tool changed meanwhile. Check its image again.");
        if (
          current &&
          JSON.stringify(current.login) !== JSON.stringify(checked.next.login) &&
          tx.table("tool_logins").find({ tool }).length
        )
          return refuse(
            "invalid",
            "Delete the tool's logins before changing its sign-in settings.",
          );
        if (current) tools.replace(current, checked.next);
        else tools.add(checked.next);
        sync(tx);
        audit(tx, who, "tool.install", tool);
        return ok(null);
      });
      if (result.ok) pending.delete(tool);
      return result;
    },
    async "tool.enable"(who, { tool, enabled }) {
      const result = store.change((tx) => {
        const tools = tx.table("tool_definitions");
        const row = tools.get(tool);
        if (!row) return missing();
        tools.replace(row, { ...row, enabled });
        sync(tx);
        audit(tx, who, "tool.enable", tool);
        return ok(null);
      });
      if (result.ok) await sendAllowedImages({ store, backend });
      return result;
    },
    async "tool.remove"(who, { tool }) {
      return store.change((tx) => {
        const tools = tx.table("tool_definitions");
        if (!tools.get(tool)) return missing();
        const mentions = (compiled?: Row<"pipeline_versions">["compiled"]) =>
          compiled?.steps.some(
            ({ step }) =>
              step.type !== "approval" &&
              step.tools?.some((item) => (typeof item === "string" ? item : item.use) === tool),
          );
        const live = new Set(
          unfinishedRuns(tx)
            .filter(({ facts }) => mentions(facts.compiled))
            .map(({ pipeline }) => pipeline),
        );
        const uses = tx
          .table("pipelines")
          .find()
          .filter(
            ({ id, version, removedAt }) =>
              live.has(id) ||
              (removedAt === undefined &&
                mentions(tx.table("pipeline_versions").get(`${id}/${version}`)?.compiled)),
          );
        if (uses.length) {
          audit(tx, who, "tool.remove", tool, false);
          return refuse(
            "invalid",
            `Remove ${tool} from these pipelines first: ${uses
              .map(({ name }) => name)
              .sort()
              .join(", ")}.`,
          );
        }
        removeLogins(tx, who, tool);
        tools.remove(tool);
        sync(tx);
        audit(tx, who, "tool.remove", tool);
        return ok(null);
      });
    },
  };
}
