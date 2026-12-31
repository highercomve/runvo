import {
  connectionPreparation,
  inputs,
  keyPreparation,
  operationInputSchema,
  programSettings,
  secretPreparation,
} from "@runvo/api";
import {
  type Action,
  id,
  operationCatalog,
  type Problem,
  type ProjectId,
  refuse,
} from "@runvo/core";
import type { ReadTx } from "@runvo/ports";
import { canIgnore, unclearAttempt } from "../inbox/ignored";

const field = (input: object, key: string): unknown => Reflect.get(input, key);

const one = <T>(input: object, key: string, parse: (value: unknown) => T | undefined) =>
  parse(field(input, key));

const projectId = id<"project">();
const pipelineId = id<"pipeline">();
const runId = id<"run">();
const askId = id<"ask">();
const memoryId = id<"knowledge">();
const triggerId = id<"trigger">();
const secretId = id<"secret">();
const fileId = id<"file">();

export function programTarget(tx: ReadTx, action: Action, input: object) {
  const selected = one(input, "project", (value) => projectId.safeParse(value).data);
  let project: ProjectId | undefined;
  const pipe = (value: unknown) => {
    const parsed = pipelineId.safeParse(value).data;
    return parsed && tx.table("pipelines").get(parsed);
  };

  const run = (value: unknown) => {
    const parsed = runId.safeParse(value).data;
    return parsed && tx.table("runs").get(parsed);
  };

  const memory = (value: unknown) => {
    const parsed = memoryId.safeParse(value).data;
    return parsed && tx.table("knowledge_items").get(parsed);
  };

  const ask = (value: unknown) => {
    const parsed = askId.safeParse(value).data;
    return parsed && tx.table("asks").get(parsed);
  };
  const target = field(input, "id");
  const pipeline = () => pipe(field(input, "pipeline"));
  const extra: (ProjectId | null | undefined)[] = [];
  const row = () => run(target);
  const trigger = () =>
    one(input, "id", (value) => {
      const parsed = triggerId.safeParse(value).data;
      return parsed && tx.table("triggers").get(parsed);
    });
  const saved = () => memory(target);
  const secret = () =>
    one(input, "id", (value) => {
      const parsed = secretId.safeParse(value).data;
      return parsed && tx.table("secrets").get(parsed);
    });

  const file = () =>
    one(input, "id", (value) => {
      const parsed = fileId.safeParse(value).data;
      return parsed && tx.table("chat_files").get(parsed);
    });

  const starts = (value: unknown) =>
    typeof value === "string" ? tx.table("start_requests").get(value) : undefined;
  const settings = field(input, "settings");
  let name: unknown = field(input, "name");
  switch (action) {
    case "secret.request":
      project = inputs["secret.request"].safeParse(input).data?.destination.project;
      break;
    case "secret.request_status": {
      const request = inputs["secret.request_status"].safeParse(input).data;
      const dest = request && tx.table("chat_secrets").get(request.id)?.request.destination;
      project = dest?.mode === "save" ? dest.project : undefined;
      break;
    }
    case "project.footer.save":
    case "project.footer.dismiss":
    case "project.trusted_repos.set":
    case "pipeline.examples":
    case "start.held":
    case "knowledge.ideas":
    case "knowledge.export":
    case "knowledge.learning":
    case "knowledge.learning_save":
    case "knowledge.learning_start":
    case "knowledge.learning_log":
    case "notification.webhook_list":
    case "notification.webhook_switch":
    case "notification.webhook_test":
    case "system.pause":
      return { project: selected };
    case "project.save":
    case "project.delete": {
      const parsed = projectId.safeParse(target).data;
      return { project: parsed, name: parsed && tx.table("projects").get(parsed)?.name };
    }
    case "pipeline.save":
      project = selected;
      if (target !== undefined) extra.push(pipe(target)?.project);
      break;
    case "pipeline.delete":
    case "pipeline.save_inputs":
      return {
        project: pipe(target)?.project,
        name: action === "pipeline.delete" ? pipe(target)?.name : name,
      };
    case "agent.update_pipelines": {
      const ids = field(input, "pipelines");
      const projects = Array.isArray(ids)
        ? ids.map((item) =>
            typeof item === "object" && item ? pipe(field(item, "id"))?.project : undefined,
          )
        : [];
      return { project: projects[0], extra: projects };
    }
    case "pipeline.proposals":
      return { project: pipeline()?.project };
    case "start.get": {
      const start = starts(target);
      return {
        outside: !!(
          start?.outside ||
          start?.textReview ||
          (start?.run && run(start.run)?.trust !== "trusted")
        ),
      };
    }
    case "start.release": {
      const ids = field(input, "ids");
      const rows = Array.isArray(ids) ? ids.map(starts) : [];
      if (!rows.length) return { name: "held starts" };
      const projects = rows.map((entry) => entry && pipe(entry.pipeline)?.project);
      return {
        project: projects[0],
        extra: projects,
        name: "held starts",
        outside: rows.some((entry) => !!(entry?.outside || entry?.textReview)),
      };
    }
    case "inbox.permit":
    case "inbox.approve":
    case "inbox.allow_more_work":
    case "inbox.get":
    case "inbox.answer":
    case "inbox.finish": {
      const question = ask(target);
      const linked = question?.run && run(question.run);
      return {
        project: linked?.project ?? question?.project,
        outside: !!linked && linked.trust !== "trusted",
      };
    }
    case "inbox.list":
      project = selected;
      for (const key of ["focus", "group"]) {
        const value = field(input, key);
        if (value === undefined) continue;
        const found = ask(value);
        extra.push(found?.run ? run(found.run)?.project : found?.project);
      }
      break;
    case "trigger.list":
      return { project: selected ?? pipeline()?.project };
    case "trigger.save":
      if (target !== undefined) extra.push(trigger()?.project);
      if (field(input, "kind") === "run" && typeof settings === "object" && settings)
        extra.push(pipe(field(settings, "source"))?.project);
      return { project: pipeline()?.project, extra };
    case "trigger.check":
    case "trigger.ack_gap":
    case "trigger.delete":
    case "trigger.switch": {
      const found = trigger();
      return { project: found?.project, name: found?.settings.name ?? found?.kind };
    }
    case "secret.save":
      return { project: selected };
    case "secret.delete":
    case "secret.switch":
      return { project: secret()?.project };
    case "knowledge.search":
      return { project: field(input, "global") ? undefined : selected };
    case "knowledge.save":
      return { project: selected, extra: target === undefined ? [] : [saved()?.project_id] };
    case "knowledge.decide": {
      const items = field(input, "items");
      const projects = Array.isArray(items)
        ? items.map((item) => memory(field(item, "id"))?.project_id)
        : [];
      return { project: projects[0] ?? undefined, extra: projects };
    }
    case "knowledge.get":
    case "knowledge.idea_done":
    case "knowledge.idea_answer":
      return { project: saved()?.project_id ?? undefined };
    case "knowledge.idea_link": {
      const linked = run(field(input, "run"));
      return {
        project: saved()?.project_id ?? undefined,
        extra: [linked?.project],
        outside: !!linked && linked.trust !== "trusted",
      };
    }
    case "knowledge.idea_start":
    case "knowledge.idea_compare":
      return { project: saved()?.project_id ?? undefined, extra: [pipeline()?.project] };
    case "knowledge.link": {
      const from = memory(field(input, "from"));
      return {
        project: from?.project_id ?? undefined,
        extra: [memory(field(input, "to"))?.project_id],
      };
    }
    case "notification.webhook_save": {
      project = selected;
      const ids = field(input, "pipelines");
      if (Array.isArray(ids)) extra.push(...ids.map((item) => pipe(item)?.project));
      break;
    }
    case "notification.webhook_delete":
      project = selected;
      name =
        project &&
        tx
          .table("projects")
          .get(project)
          ?.webhooks?.find(({ id }) => id === target)?.name;
      break;
    case "chat.delete": {
      const parsed = id<"conversation">().safeParse(target).data;
      name = parsed && tx.table("conversations").get(parsed)?.title;
      break;
    }
    case "chat.drop_file":
      name = file()?.name;
      break;
    case "chat.pending":
      name = field(input, "message");
      break;
    case "skill.delete":
      name = typeof target === "string" ? tx.table("skills").get(target)?.name : undefined;
      break;
    case "tool.remove":
      name = field(input, "tool");
      break;
    case "tool.delete": {
      const parsed = id<"login">().safeParse(field(input, "login")).data;
      name = parsed && tx.table("tool_logins").get(parsed)?.name;
      break;
    }
    case "notification.telegram_unlink":
      name = "Telegram";
      break;
    case "system.stop_everything":
      name = "everything";
      break;
    case "system.free_up_space":
      name = row()?.facts.compiled.pipeline.name ?? "unused run files";
      break;
  }
  return { project, extra, name };
}

export function programRestriction(action: Action, input: object): Problem | undefined {
  const settings = field(input, "settings");
  const protectedField = (value: object) =>
    Object.keys(value).some((key) => /token|password|credential|cookie|secret|^key$/i.test(key));
  let text: string | undefined;
  if (action === "notification.telegram_save" && field(input, "token") !== undefined)
    text = "The owner enters the bot token at /notifications.";
  if (action === "system.save_settings" && !programSettings.safeParse(input).success)
    text = "Give supported app preferences. Check describe_operation for system.save_settings.";
  if (action === "notification.webhook_save" && field(input, "address") !== undefined)
    text = `The owner enters the webhook address. Open /projects/${field(input, "project")}?webhook=${field(input, "id") ?? "new"}#project-webhooks.`;
  if (
    (typeof settings === "object" && settings && protectedField(settings)) ||
    (action === "system.save_settings" && protectedField(input))
  )
    text = "Enter credentials in the app at /connections-and-secrets.";
  if (text) return { code: "not_allowed", text };
}

export function programConfirmation(
  action: Action,
  input: object,
  confirm: unknown,
  name: unknown,
): Problem | undefined {
  const deletes =
    (operationCatalog[action].kind === "delete" &&
      !(action === "start.release" && field(input, "start") === true)) ||
    (action === "pipeline.save_inputs" && field(input, "values") === null) ||
    (action === "chat.pending" &&
      ["remove", "edit"].some((value) => value === field(input, "action")));
  if (deletes && (typeof name !== "string" || confirm !== name))
    return {
      code: "invalid",
      text:
        typeof name === "string"
          ? `Set confirm to ${JSON.stringify(name)} to confirm this action.`
          : "Read the target first and repeat its name in confirm.",
      at: { field: "confirm" },
    };
  return undefined;
}

export function ownerHandoff(tx: ReadTx, scope: ProjectId[] | "all", action: Action, raw: unknown) {
  const handoff = operationCatalog[action].owner;
  if (!handoff) return;
  const schema =
    action === "inbox.ignore" || action === "inbox.move_back"
      ? inputs[action]
      : operationInputSchema(action);
  const data = schema?.safeParse(raw).data;
  const input = typeof data === "object" && data ? data : undefined;
  const target = input && programTarget(tx, action, input);
  if (
    scope !== "all" &&
    (!target?.project ||
      !scope.includes(target.project) ||
      target.extra?.some((project) => !project || !scope.includes(project)))
  )
    return;
  let url = handoff.path;
  if (input && action === "person.make_key") {
    url += `?draft=${encodeURIComponent(JSON.stringify(keyPreparation.parse(input)))}`;
  } else if (input && action === "person.revoke_key") {
    const { id } = inputs["person.revoke_key"].parse(input);
    url += `?revoke=${encodeURIComponent(id)}`;
  } else if (input && action === "secret.save") {
    const prepared = secretPreparation.parse(input);
    url += `?name=${encodeURIComponent(prepared.name)}${prepared.project ? `&project=${prepared.project}` : ""}`;
  } else if (input && action === "connection.save") {
    const prepared = connectionPreparation.parse(input);
    const existing =
      prepared.id ??
      tx
        .table("connections")
        .find({ name: prepared.name })
        .find((row) => row.removedAt === undefined)?.id;
    url += existing
      ? `?connection=${encodeURIComponent(existing)}`
      : `?connectionName=${encodeURIComponent(prepared.name)}&kind=${prepared.kind}`;
  } else if (input && (action === "secret.delete" || action === "connection.delete")) {
    url += `?${action === "secret.delete" ? "deleteSecret" : "deleteConnection"}=${encodeURIComponent(inputs[action].parse(input).id)}`;
  } else if (action === "inbox.ignore" || action === "inbox.move_back") {
    const ignoring = action === "inbox.ignore";
    const entries = !input
      ? []
      : ignoring
        ? inputs[action].parse(input).ids.map((id) => ({ id }))
        : inputs[action].parse(input).entries;
    const eligible = new Set(
      entries.flatMap((entry) => {
        const ask = tx.table("asks").get(entry.id);
        const run = ask?.run ? tx.table("runs").get(ask.run) : undefined;
        if (!ask || !run) return [];
        const valid =
          "token" in entry
            ? ask.ignored?.token === entry.token && unclearAttempt(run, ask)
            : canIgnore(ask, run);
        return valid ? [ask.id] : [];
      }),
    );
    const [id] = eligible;
    if (id && eligible.size === 1) url += `?ask=${id}`;
    if (!ignoring) url += "#ignored";
  } else if (input && action.startsWith("inbox.")) {
    url += `?ask=${String(field(input, "id"))}`;
  } else if (input && action === "knowledge.decide") {
    const items = inputs["knowledge.decide"].pick({ items: true }).parse(input).items;
    return {
      ok: false as const,
      problems: items.map(({ id, version }) => {
        const project = tx.table("knowledge_items").get(id)?.project_id;
        const url = `${project ? `/projects/${project}/knowledge` : handoff.path}?item=${id}&version=${version}`;
        return { code: "not_allowed" as const, text: `${handoff.reason} Open ${url}.`, url };
      }),
    };
  } else if (input && action === "tool.install") {
    const { tool, ticket } = inputs["tool.install"].parse(input);
    url += `?tool=${tool}&ticket=${ticket}`;
  } else if (input && action === "notification.webhook_delete") {
    const { project, id } = inputs["notification.webhook_delete"].parse(input);
    url = `/projects/${project}?webhook=${id}&removeWebhook=true#project-webhooks`;
  }
  return {
    ok: false as const,
    problems: [{ code: "not_allowed" as const, text: `${handoff.reason} Open ${url}.`, url }],
  };
}

export const programRequired = () =>
  refuse(
    "not_allowed",
    "This operation requires a Use everything key. The owner manages keys at /keys.",
  );
