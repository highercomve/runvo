import { inputs, type Operations, programTriggerSave, READS } from "@runvo/api";
import {
  type Action,
  accessRules,
  type Caller,
  type ExecutionId,
  ok,
  operationCatalog,
  type PipelineId,
  type ProjectId,
  type ProposalId,
  id as parseId,
  type RequestId,
  type Result,
  type RunId,
  refuse,
  runOwnerDecision,
  type Subject,
  stepName,
} from "@runvo/core";
import type { Ports, ReadTx } from "@runvo/ports";
import { namedSecretIn } from "../connections";
import type { Door, Services, Visitor } from "../interfaces";
import { notificationHandlers } from "../notifications";
import { webhookHandlers } from "../notifications/webhooks";
import { ownerOf, sessionId } from "../people";
import {
  ownerHandoff,
  programConfirmation,
  programRequired,
  programRestriction,
  programTarget,
} from "./program";

type Named = (text: string) => string | undefined;
/** What it is called. */
function credentialIn(value: unknown, known: Named): string | undefined {
  if (typeof value === "string")
    return known(value) ?? (/runvo_[0-9a-f]{64}/.test(value) ? "a key for programs" : undefined);
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return undefined;
  for (const item of Array.isArray(value) ? value : Object.entries(value).flat()) {
    const name = credentialIn(item, known);
    if (name) return name;
  }
}

const refuseCredential = (name: string, scoped: boolean) =>
  refuse(
    "not_allowed",
    `Keep credential values in Runvo. This contains the value of ${scoped ? "a saved secret" : name}. Use its name instead, and take the value out of the saved text.`,
  );

const DAY = 24 * 60 * 60_000;
/** Anybody may ask these; who may really set up or sign in is decided by `People`. */
const OPEN: readonly Action[] = ["person.set_up", "person.sign_in", "system.status"];

/** What still works while the app is locked (CONTRACTS 11.2): looking, signing in and out, and a backup. */
const WHILE_LOCKED: readonly Action[] = [
  ...READS,
  "person.set_up",
  "person.sign_in",
  "person.sign_out",
  "notification.disable",
  "notification.telegram_remove",
  "notification.telegram_unlink",
  "system.backup",
  "system.backup_now",
];

/** Kept instead of the answer with a new key, which is shown once and never stored. */
const KEY_SHOWN = refuse(
  "changed_meanwhile",
  "This key was already made and is shown only once. Revoke it and make a new one.",
);
const PAIRING_SHOWN = refuse(
  "changed_meanwhile",
  "This pairing code is shown once. Get a new code.",
);
const hiddenAnswer = (action: Action) => (action === "person.pair" ? PAIRING_SHOWN : KEY_SHOWN);

function shownOnce(action: Action, result: Result<unknown>) {
  return (
    result.ok &&
    (action === "person.make_key" ||
      action === "person.pair" ||
      action === "system.recovery_make" ||
      (action === "trigger.save" &&
        result.value &&
        typeof result.value === "object" &&
        "credential" in result.value))
  );
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Handlers = {
  [A in Action]: (
    who: Caller,
    input: Operations[A]["in"],
    request: RequestId,
  ) => Promise<Result<Operations[A]["out"]>>;
};
type Schema<T> = {
  safeParse(
    input: unknown,
  ): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[] }[] } };
};
const schemas: { [A in Action]: Schema<Operations[A]["in"]> } = inputs;

function moduleOf(services: Services, action: Action): Partial<Handlers> | undefined {
  if (action === "secret.request" || action === "secret.request_status") return services.chat;
  const modules: Record<string, Partial<Handlers>> = {
    project: services.projects,
    pipeline: services.pipelines,
    start: services.starts,
    run: services.runs,
    inbox: services.inbox,
    agent: services.agents,
    chat: services.chat,
    skill: services.skills,
    knowledge: services.knowledge,
    person: services.people,
    system: services.system,
    trigger: services.triggers,
    secret: services.connections,
    connection: services.connections,
    tool: services.tools,
  };
  return modules[action.slice(0, action.indexOf("."))];
}

/** What needs the session of the visitor, which a module never sees. */
function ofSession(
  { people }: Services,
  ports: Ports,
  session: string | undefined,
  csrf: string,
): Partial<Handlers> {
  return {
    ...(session && notificationHandlers(ports, sessionId(session))),
    async "person.me"(who, input, request) {
      const me = await people["person.me"](who, input, request);
      return me.ok ? ok({ ...me.value, csrf }) : me;
    },
    async "person.sign_out"(who, input, request) {
      const out = await people["person.sign_out"](who, input, request);
      if (out.ok && session) people.close(session, input.device);
      return out;
    },
  };
}

/** The id of the thing that was asked about. Never a value, so no secret gets into the log. */
function aboutOf(action: Action, input: unknown): string {
  const fields = new Map(typeof input === "object" && input ? Object.entries(input) : []);
  if (
    action === "agent.update_pipelines" ||
    action === "agent.save_model_list" ||
    action === "agent.delete_model_list"
  )
    return stepName.safeParse(fields.get("name")).data ?? "";
  const found = ["id", "pipeline", "project", "login", "to"]
    .map((name) => fields.get(name))
    .find((value) => typeof value === "string");
  return typeof found === "string" && UUID.test(found) ? found : "";
}

/** Resolve the actual target before checking a key's scope. */
function targetOf(
  tx: ReadTx,
  action: Action,
  input: object,
): Pick<Subject, "project" | "pipeline"> & { outside?: boolean; tainted?: boolean } {
  const fields = new Map<string, unknown>(Object.entries(input));
  const id = String(fields.get("id"));
  const ofRun = (run: RunId | undefined) => {
    const row = run && tx.table("runs").get(run);
    return row
      ? {
          project: row.project,
          pipeline: row.pipeline,
          outside: row.trust === "untrusted",
          tainted: row.trust !== "trusted",
        }
      : {};
  };

  const ofPipeline = (pipeline: PipelineId | undefined) => {
    const row = pipeline && tx.table("pipelines").get(pipeline);
    return row ? { project: row.project, pipeline: row.id } : {};
  };
  const project = fields.get("project") as ProjectId | undefined;
  const pipeline = fields.get("pipeline") as PipelineId | undefined;
  switch (action) {
    case "project.trusted_repos.get":
    case "project.setup":
    case "project.setup_look":
    case "project.setup_preview":
    case "project.setup_save":
    case "pipeline.list":
      return { project };
    case "run.list":
      return pipeline ? ofPipeline(pipeline) : { project };
    case "pipeline.check":
    case "pipeline.catalog":
    case "pipeline.propose":
      return fields.has("id") ? ofPipeline(id as PipelineId) : { project };
    case "pipeline.proposal": {
      const proposal = tx.table("pipeline_proposals").get(id as ProposalId);
      return proposal ? { project: proposal.project, pipeline: proposal.pipeline } : {};
    }
    case "pipeline.get":
      return ofPipeline(id as PipelineId);
    case "start.now":
      return ofPipeline(pipeline);
    case "start.waiting": {
      const restartOf = fields.get("restartOf") as RunId | undefined;
      return restartOf ? ofRun(restartOf) : pipeline ? ofPipeline(pipeline) : { project };
    }
    case "start.stop":
    case "start.get":
      return ofPipeline(tx.table("start_requests").get(id)?.pipeline);
    case "run.get":
    case "run.press":
    case "run.files":
    case "run.page":
    case "run.inspect":
    case "run.given":
    case "system.space_to_free":
    case "system.free_up_space":
      return ofRun(id as RunId);
    case "run.log":
      return ofRun(tx.table("executions").get(fields.get("execution") as ExecutionId)?.run);
    case "run.activity":
      return ofRun(
        tx.table("executions").find({ attempt: String(fields.get("attempt")) }, { limit: 1 })[0]
          ?.run,
      );
    default:
      return {};
  }
}

/** What a key for chosen projects may not see looks the same as what doesn't exist. */
export const beyondKey = () =>
  refuse("not_found", "There is no such thing, or this key can't see it.");

export function makeDoor(
  ports: Ports,
  all: () => Services,
  notifications = notificationHandlers,
): Door {
  const { store, clock } = ports;
  /** Writes that are still running, so that a repeat waits for the first answer. */
  const running = new Map<string, { action: Action; answer: Promise<unknown> }>();

  function record(who: Caller, action: Action, input: unknown, allowed: boolean) {
    store.change((tx) =>
      tx.table("audit").add({
        id: clock.newId(),
        at: clock.now(),
        by: who.actor,
        entry: who.entry,
        action,
        about: aboutOf(action, input),
        allowed,
        ...(who.key && { key: who.key.name }),
      }),
    );
  }

  function check<A extends Action>(
    who: Visitor,
    action: A,
    input: unknown,
    review = false,
  ): Result<Operations[A]["in"]> {
    if (who.operation && who.caller?.key?.may !== "use_everything")
      return who.caller ? programRequired() : refuse("signed_out", "Connect a Use everything key.");
    if (!who.caller && !OPEN.includes(action)) return refuse("signed_out", "Please sign in.");
    if (!Object.hasOwn(schemas, action)) return refuse("not_found", "There is no such action.");
    const callerKey = who.caller?.key;
    if (callerKey?.may === "use_everything" && who.caller && operationCatalog[action].owner) {
      const caller = who.caller;
      const handoff = store.read((tx) => {
        if (
          !("user" in caller.actor) ||
          caller.actor.user !== ownerOf(tx)?.id ||
          caller.entry !== "cli" ||
          callerKey.pipelines
        )
          return;
        return ownerHandoff(tx, callerKey.projects, action, input);
      });
      if (!handoff) return beyondKey();
      record(caller, action, input, false);
      return handoff;
    }
    const parsed = schemas[action].safeParse(input);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path.join(".");
      return refuse(
        "invalid",
        field ? `"${field}" isn't right.` : "This request isn't right.",
        field ? { field } : undefined,
      );
    }
    if (!who.caller) return ok(parsed.data);
    const caller = who.caller;
    const full = caller.key?.may === "use_everything";
    const projects = caller.key?.projects;
    const body = parsed.data as object;
    const program = full ? store.read((tx) => programTarget(tx, action, body)) : undefined;
    if (
      projects &&
      projects !== "all" &&
      program?.extra?.some((project) => !project || !projects.includes(project))
    )
      return beyondKey();
    const subjectTarget = store.read((tx) => ({
      owner: ownerOf(tx)?.id,
      ...targetOf(tx, action, parsed.data as object),
      mainLogin:
        action.startsWith("agent.") &&
        "login" in (parsed.data as object) &&
        (() => {
          const login = parseId<"login">().safeParse(
            Reflect.get(parsed.data as object, "login"),
          ).data;
          return login && tx.table("logins").get(login)?.main;
        })(),
    }));
    const button =
      action === "run.press"
        ? new Map(Object.entries(parsed.data as object)).get("button")
        : undefined;
    if (
      (who.caller.key || who.caller.entry === "main_agent") &&
      action === "run.press" &&
      typeof parsed.data === "object" &&
      parsed.data &&
      "sendAgain" in parsed.data &&
      parsed.data.sendAgain !== undefined
    ) {
      record(who.caller, action, parsed.data, false);
      return refuse(
        "not_allowed",
        "The owner chooses whether to send the answer again on the run page.",
      );
    }
    if (
      who.caller.entry === "main_agent" &&
      (["run.get", "inbox.get"].includes(action) ||
        (["run.log", "run.activity", "run.given", "run.files"].includes(action) &&
          subjectTarget.tainted !== false))
    )
      return refuse("not_allowed", "Read run.inspect or run.page for run information.");
    const stopping =
      full && (button === "stop_run" || button === "stop_step" || button === "stop_explanation");
    const privateRun =
      !stopping &&
      (subjectTarget.outside || (full && subjectTarget.tainted) || program?.outside) &&
      action !== "run.inspect" &&
      action !== "run.page";
    const subject = {
      ...subjectTarget,
      ...(program?.project && { project: program.project }),
      ...(typeof button === "string" && { fields: [button] }),
    };
    if (full && projects !== "all" && subject.project && !projects?.includes(subject.project))
      return beyondKey();
    if (
      privateRun &&
      (who.caller.key || (who.caller.entry !== "app" && who.caller.entry !== "public_app"))
    ) {
      record(who.caller, action, parsed.data, false);
      return refuse(
        "not_allowed",
        full
          ? "The owner must review this outside run in the app. Open /inbox."
          : "The owner must review this untrusted run in the app. Open /inbox.",
      );
    }
    const verdict = accessRules.can(who.caller, action, subject);
    const retention = action === "system.space_to_free" || action === "system.free_up_space";
    const needsSession =
      privateRun ||
      subjectTarget.mainLogin ||
      button === "explain_failure" ||
      button === "stop_explanation" ||
      button === "accept_explanation" ||
      button === "fix_failure" ||
      action.startsWith("system.backup") ||
      retention ||
      action.startsWith("notification.") ||
      action === "inbox.ignore" ||
      action === "inbox.move_back" ||
      action.startsWith("chat.") ||
      (action === "agent.sign_in" && "main" in (parsed.data as object)) ||
      action.startsWith("skill.") ||
      action.startsWith("knowledge.") ||
      action === "project.setup_save" ||
      action === "start.stop" ||
      action === "trigger.text_review" ||
      action === "trigger.decide_text" ||
      action === "pipeline.proposals" ||
      action === "pipeline.decide_proposal" ||
      (action === "pipeline.proposal" && !who.caller.key);
    if (action === "notification.desktop_read" && verdict === "yes") return ok(parsed.data);
    if (full && verdict === "yes") {
      if (action === "trigger.save") {
        const trigger = programTriggerSave.safeParse(body);
        if (!trigger.success) {
          const field = trigger.error.issues[0]?.path.join(".");
          return refuse(
            "invalid",
            `Check ${field || "the settings"} with describe_operation for trigger.save.`,
          );
        }
      }
      const restriction = programRestriction(action, body);
      if (restriction) {
        record(caller, action, parsed.data, false);
        return { ok: false, problems: [restriction] };
      }
      return ok(parsed.data);
    }
    if (
      review &&
      who.caller.entry === "main_agent" &&
      (verdict === "needs_button" || verdict === "needs_button_in_app")
    )
      return ok(parsed.data);
    const mainRead =
      who.caller.entry === "main_agent" &&
      READS.includes(action) &&
      (!action.startsWith("notification.") ||
        action === "notification.webhook_list" ||
        action === "notification.status");
    if (
      verdict === "yes" &&
      (!needsSession ||
        mainRead ||
        ((who.session || (!retention && who.chatApproved)) && !who.caller.key))
    )
      return ok(parsed.data);
    record(who.caller, action, parsed.data, false);
    const { key } = who.caller;
    const reason =
      full && action === "run.press" && typeof button === "string" && runOwnerDecision(button);
    if (reason) return refuse("not_allowed", `${reason} Open /runs/${Reflect.get(body, "id")}.`);
    if (
      key &&
      accessRules.can(
        { ...who.caller, key: { ...key, projects: "all", pipelines: undefined } },
        action,
        subject,
      ) === "yes"
    )
      return beyondKey();
    return refuse(
      "not_allowed",
      verdict === "no" ? "You aren't allowed to do this." : "This needs your approval first.",
    );
  }

  async function call<A extends Action>(
    who: Visitor,
    action: A,
    input: Operations[A]["in"],
    request: RequestId,
  ): Promise<Result<Operations[A]["out"]>> {
    const services = all();
    const cookie = who.session;
    const csrf = cookie
      ? store.read((tx) => tx.table("sessions").get(sessionId(cookie))?.csrf)
      : undefined;
    const own = ofSession(services, ports, cookie, csrf ?? "");
    if (action === "notification.desktop_read") Object.assign(own, notifications(ports));
    if (who.caller?.key?.may === "use_everything" && "user" in who.caller.actor)
      Object.assign(own, notifications(ports, undefined, who.caller.actor.user));
    const webhooks =
      action.startsWith("notification.webhook_") &&
      (who.chatApproved || who.caller?.entry === "main_agent")
        ? webhookHandlers(ports, undefined, store.read(ownerOf)?.id)
        : undefined;
    const module: Partial<Handlers> | undefined =
      webhooks ?? (own[action] ? own : moduleOf(services, action));
    const caller: Caller = who.caller ?? {
      actor: { service: "app", id: "visitor" },
      entry: who.listener === "public_app" ? "public_app" : "app",
    };
    const result =
      (await module?.[action]?.(caller, input, request)) ??
      refuse("unavailable", "This isn't available yet.");
    if (
      caller.key?.may === "use_everything" &&
      result.ok &&
      result.value &&
      typeof result.value === "object"
    ) {
      if (action === "trigger.save" && "credential" in result.value) delete result.value.credential;
      if (action === "notification.webhook_save" && "signingSecret" in result.value)
        delete result.value.signingSecret;
    }
    return result;
  }

  /** Runs a write once for each request id of a caller. */
  function once<A extends Action>(
    who: Visitor,
    action: A,
    input: Operations[A]["in"],
    request: RequestId,
  ): Promise<Result<Operations[A]["out"]>> {
    type Answer = Promise<Result<Operations[A]["out"]>>;
    // A stranger can't make us store anything.
    if (!who.caller) return call(who, action, input, request);
    const { caller } = who;
    // The chat module can read its own saved reply by request id. Keep its text out of request history.
    const chatReplay =
      caller.key?.may === "use_everything" && (action === "chat.open" || action === "chat.send");
    const scopedRequest = chatReplay ? (`key/${caller.key?.id}/${request}` as RequestId) : request;
    // Keys act for their owner, but never get the answer of another caller.
    const session =
      action.startsWith("notification.") && who.session ? sessionId(who.session) : undefined;
    const id = `${session ? `session/${session}` : caller.key ? `key/${caller.key.id}` : "user" in caller.actor ? caller.actor.user : `${caller.actor.service}/${caller.actor.id}`}:${request}`;
    const active = running.get(id);
    const before =
      active ??
      store.change((tx) => {
        // A claimed chat card may still be recovering a completed request. Never turn that receipt into a new write.
        for (const row of tx.table("requests").find())
          if (row.at <= clock.now() - DAY && !(who.chatApproved && row.id === id))
            tx.table("requests").remove(row.id);
        const row = tx.table("requests").get(id);
        return row && { action: row.action, answer: row.answer };
      });
    if (before && before.action !== action)
      return Promise.resolve(refuse("invalid", "This request id was already used."));
    // Begun, but never answered: the app stopped in between.
    if (before && before.answer === null)
      return Promise.resolve(
        refuse(
          "changed_meanwhile",
          "Runvo stopped while it was doing this. Look whether it happened before you try again.",
        ),
      );
    if (before)
      return (Promise.resolve(before.answer) as Answer).then((result) =>
        chatReplay && !active && result.ok
          ? call(who, action, input, scopedRequest)
          : shownOnce(action, result)
            ? hiddenAnswer(action)
            : result,
      );
    if (caller.key?.may === "use_everything") {
      const problem = store.read((tx) =>
        programConfirmation(
          action,
          input,
          who.operation?.confirm,
          programTarget(tx, action, input).name,
        ),
      );
      if (problem) return Promise.resolve({ ok: false, problems: [problem] });
    }
    const begun = { id, action, answer: null, at: clock.now() };
    store.change((tx) => tx.table("requests").add(begun));
    const answer = (async () => {
      let result: Result<Operations[A]["out"]>;
      try {
        result = await call(who, action, input, scopedRequest);
      } catch (error) {
        // The module's transaction has kept nothing, so the same request may come again.
        store.change((tx) => tx.table("requests").remove(id));
        throw error;
      }
      // These writes save their audit record in the same transaction.
      const audited =
        action.startsWith("notification.webhook_") ||
        action.startsWith("skill.") ||
        action.startsWith("knowledge.") ||
        action.startsWith("tool.") ||
        action === "trigger.decide_text" ||
        action === "project.footer.save" ||
        action === "project.setup_save" ||
        (caller.key?.may === "use_everything" &&
          (action === "pipeline.save" || action === "pipeline.delete")) ||
        action === "pipeline.propose" ||
        action === "start.now" ||
        action === "agent.save_model_list" ||
        action === "agent.delete_model_list" ||
        action === "agent.save" ||
        action === "agent.archive" ||
        action === "agent.delete" ||
        action === "system.free_up_space" ||
        action === "system.backup_settings" ||
        (action === "run.press" &&
          "button" in input &&
          (input.button === "explain_failure" ||
            input.button === "fix_failure" ||
            (input.button === "restart_run" && caller.key !== undefined)));
      const manualBackup = action === "system.backup_now" || action === "system.backup";
      if (!manualBackup && !chatReplay && (!audited || !result.ok))
        record(caller, action, input, true);
      store.change((tx) => {
        if (manualBackup)
          tx.table("audit").add({
            id: clock.newId(),
            at: clock.now(),
            by: caller.actor,
            entry: caller.entry,
            ...(caller.key && { key: caller.key.name }),
            action,
            allowed: result.ok,
            about: result.ok ? "" : (result.problems[0]?.text ?? ""),
          });
        if (chatReplay && caller.key)
          tx.table("audit").add({
            id: clock.newId(),
            at: clock.now(),
            by: caller.actor,
            entry: caller.entry,
            action,
            allowed: result.ok,
            about: aboutOf(action, input),
            key: caller.key.name,
          });
        const requests = tx.table("requests");
        if (
          caller.key &&
          action === "start.now" &&
          request.startsWith("mcp/") &&
          !result.ok &&
          result.problems.every(({ code }) => code === "paused")
        )
          requests.remove(id);
        else
          requests.replace(begun, {
            ...begun,
            answer: shownOnce(action, result)
              ? hiddenAnswer(action)
              : chatReplay && result.ok
                ? ok(null)
                : action === "notification.webhook_save" && result.ok
                  ? ok({})
                  : result,
          });
      });
      return result;
    })().finally(() => running.delete(id));
    running.set(id, {
      action,
      answer:
        action === "notification.webhook_save"
          ? answer.then(
              (result) => (result.ok ? ok({}) : result),
              () => refuse("unavailable", "This request could not be finished."),
            )
          : answer,
    });
    return answer;
  }

  return {
    review: (who, action, input) => check(who, action, input, true),
    handle(who, action, input, request) {
      const key = who.caller?.key;
      if (!key) return handle(who, action, input, request);
      const problem = (value: unknown) => {
        const name = store.read((tx) => credentialIn(value, namedSecretIn(tx, ports.vault)));
        return name === undefined ? undefined : refuseCredential(name, key.projects !== "all");
      };
      const given = problem([input, request, who.operation?.confirm]);
      if (given) return Promise.resolve(given);
      return handle(who, action, input, request).then((answer) => problem(answer) ?? answer);
    },
  };

  async function handle<A extends Action>(
    who: Visitor,
    action: A,
    input: unknown,
    request?: RequestId,
  ): Promise<Result<Operations[A]["out"]>> {
    const checked = check<A>(who, action, input);
    if (!checked.ok) return checked;
    const turnsTelegramOff =
      action === "notification.telegram_switch" &&
      "on" in checked.value &&
      checked.value.on === false;
    const turnsDesktopOff =
      action === "notification.desktop_switch" &&
      "on" in checked.value &&
      checked.value.on === false;
    const locked =
      WHILE_LOCKED.includes(action) || turnsTelegramOff || turnsDesktopOff
        ? undefined
        : all().system.locked();
    if (locked)
      return refuse(
        "locked",
        `The app is locked: ${locked}. Ask the owner to restore a backup into a new installation. Open /backups.`,
      );
    if (READS.includes(action))
      return call(who, action, checked.value, request ?? (clock.newId() as RequestId));
    if (!request) return refuse("invalid", "This request has no id.");
    // Opening a review may queue a check, but its provider text must never enter request history.
    if (
      who.caller?.key?.may !== "use_everything" &&
      (action === "chat.send" ||
        action === "chat.open" ||
        action === "chat.pending" ||
        action === "chat.delete")
    ) {
      const answer = await call(who, action, checked.value, request);
      if (who.caller) record(who.caller, action, checked.value, answer.ok);
      return answer;
    }
    if (action === "chat.secret_give" || action === "chat.secret_answer")
      return call(who, action, checked.value, request);
    if (action === "trigger.text_review") return call(who, action, checked.value, request);
    if (
      who.caller?.entry === "telegram" &&
      (action.startsWith("inbox.") || action === "start.now" || action === "run.press")
    )
      return call(who, action, checked.value, request);
    if (action !== "person.sign_out" || !who.caller)
      return once(who, action, checked.value, request);
    // Never answered from memory: each session must really end.
    record(who.caller, action, checked.value, true);
    return call(who, action, checked.value, request);
  }
}
