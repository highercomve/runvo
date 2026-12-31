import { createHash } from "node:crypto";
import { inputs } from "@runvo/api";
import type { Action } from "@runvo/core";
import type { ReadTx, Row, Tables, Vault } from "@runvo/ports";
import { canIgnore, unclearAttempt } from "../inbox/ignored";
import { ownerOf } from "../people";
import { savedInputsOf } from "../pipelines";
import { runNameFor } from "../runs/view";

function byId<K extends keyof Tables>(tx: ReadTx, table: K, value: unknown): Row<K> | undefined {
  return typeof value === "string" ? tx.table(table).get(value as Row<K>["id"]) : undefined;
}

/** Keep only a fingerprint of the values this operation depends on. */
export function basisOf(tx: ReadTx, action: Action, input: object, vault?: Vault) {
  const fields = new Map(Object.entries(input));
  const id = fields.get("id");
  const name = fields.get("name");
  const project = byId(
    tx,
    "projects",
    fields.get("project") ?? (action.startsWith("project.") ? id : undefined),
  );
  const pipeline = byId(
    tx,
    "pipelines",
    fields.get("pipeline") ?? (action.startsWith("pipeline.") ? id : undefined),
  );
  const setting = (key: string) => tx.table("settings").get(key)?.value;
  let label = pipeline?.name ?? project?.name;
  let observed: unknown = [project?.id, project?.removedAt];
  const namespace = action.split(".")[0];
  switch (namespace) {
    case "inbox": {
      const entries =
        action === "inbox.ignore"
          ? inputs[action].parse(input).ids.map((id) => ({ id }))
          : action === "inbox.move_back"
            ? inputs[action].parse(input).entries
            : [];
      const owner = ownerOf(tx);
      const names: string[] = [];
      observed = entries.map((entry) => {
        const { id } = entry;
        const ask = tx.table("asks").get(id);
        const run = ask?.run && tx.table("runs").get(ask.run);
        const eligible =
          ask &&
          run &&
          ("token" in entry
            ? ask.ignored?.token === entry.token && unclearAttempt(run, ask)
            : canIgnore(ask, run));
        if (eligible && owner && run && ask.step && ask.mayAnswer.includes(owner.id)) {
          names.push(
            `• ${runNameFor({ actor: { user: owner.id }, entry: "app" }, tx, run, vault)} · ${ask.step} (/runs/${run.id})`,
          );
        }
        return ask && [ask.id, ask.state, ask.ignored?.token, run && [run.state, run.facts.basis]];
      });
      label = [...new Set(names)].join("\n");
      break;
    }
    case "notification": {
      const webhook = project?.webhooks?.find((row) => row.id === id);
      label = webhook?.name ?? label;
      observed = webhook;
      break;
    }
    case "project":
      observed = [
        project?.name,
        project?.removedAt,
        project?.footer,
        project?.footerHint,
        action === "project.trusted_repos.set" && setting(`trusted_repos:${project?.id}`),
        action === "project.delete" &&
          project &&
          tx
            .table("pipelines")
            .find({ project: project.id })
            .map(({ id, version, removedAt }) => [id, version, removedAt]),
      ];
      break;
    case "pipeline":
      observed = pipeline && [
        pipeline.version,
        pipeline.removedAt,
        savedInputsOf(tx, pipeline.id).find((entry) => entry.name === name),
      ];
      break;
    case "agent": {
      const login = byId(tx, "logins", fields.get("login"));
      const targets =
        action === "agent.update_pipelines" ? inputs[action].parse(input).pipelines : undefined;
      label = login?.agent ?? (typeof name === "string" ? name : undefined);
      observed = [
        login && [login.folder, login.account, login.expired],
        byId(tx, action.endsWith("model_list") ? "model_lists" : "saved_agents", name),
        targets?.map(({ id }) => {
          const row = tx.table("pipelines").get(id);
          return row && [row.id, row.version, row.removedAt];
        }),
      ];
      break;
    }
    case "skill": {
      const skill = byId(tx, "skills", id);
      label = skill?.name;
      observed = skill;
      break;
    }
    case "trigger": {
      const trigger = byId(tx, "triggers", id);
      const triggerName = trigger?.settings.name;
      label =
        typeof triggerName === "string"
          ? triggerName
          : (label ?? byId(tx, "pipelines", trigger?.pipeline)?.name);
      observed = [
        pipeline && [pipeline.version, pipeline.removedAt],
        trigger && [
          trigger.pipeline,
          trigger.kind,
          trigger.on,
          trigger.settings,
          trigger.removedAt,
          trigger.httpProof?.version,
          action === "trigger.ack_gap" && [
            trigger.recovery?.since,
            trigger.recovery?.gapAcknowledgedTo,
          ],
        ],
      ];
      break;
    }
    case "connection": {
      const connection = byId(tx, "connections", id);
      label = connection?.name;
      observed = connection && [
        connection.version,
        connection.name,
        connection.address,
        connection.on,
        connection.removedAt,
      ];
      break;
    }
    case "tool": {
      const login = byId(tx, "tool_logins", fields.get("login"));
      const definition = byId(tx, "tool_definitions", fields.get("tool") ?? login?.tool ?? id);
      label = login?.name ?? definition?.id;
      observed = [definition, login?.revision];
      break;
    }
    case "knowledge": {
      const ids = [id, fields.get("from"), fields.get("to")];
      const item = byId(tx, "knowledge_items", id);
      if (item) label = tx.table("knowledge_versions").get(`${item.id}/${item.version}`)?.title;
      observed = [
        project?.removedAt,
        ids.map((key) => byId(tx, "knowledge_items", key)),
        byId(tx, "idea_runs", fields.get("run")),
        action.startsWith("knowledge.learning_") &&
          project &&
          tx.table("learners").get(project.id)?.settings,
      ];
      break;
    }
    case "system": {
      const scope = fields.get("project");
      observed = [
        project?.removedAt,
        setting(
          action === "system.pause"
            ? scope
              ? `pause:${scope}`
              : "pause"
            : action.startsWith("system.backup")
              ? "backup_settings"
              : "app",
        ),
      ];
      break;
    }
    case "chat": {
      const chat = byId(tx, "conversations", id);
      label = chat?.title;
      observed =
        action === "chat.configure"
          ? setting("main_agent")
          : chat && [
              chat.title,
              chat.deleted,
              action === "chat.choose" && chat.choice,
              action === "chat.stop_turn" && chat.box?.message,
            ];
      break;
    }
  }
  return {
    basis: createHash("sha256")
      .update(JSON.stringify(observed ?? null))
      .digest("hex"),
    label,
  };
}
