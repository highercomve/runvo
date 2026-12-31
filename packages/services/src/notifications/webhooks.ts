import {
  type Caller,
  ok,
  type ProjectId,
  refuse,
  type WebhookMessage,
  type WebhookResult,
  type WebhookView,
} from "@runvo/core";
import type { Clock, Job, Ports, ReadTx, Row, SavedWebhook, Tx } from "@runvo/ports";
import { explainerMask, maskRunText } from "../connections";
import type { Handles } from "../interfaces";
import { causeOf, runStopText } from "../runs/ending";
import type { PushTask } from "./index";

type Delivery = Extract<Job["job"], { do: "webhook" }>;
const retryAfter = [10_000, 60_000, 300_000, 1_800_000, 7_200_000];
const paused = (tx: ReadTx) => Boolean(tx.table("settings").get("standby"));
const locked = (tx: ReadTx) => Boolean(tx.table("settings").get("locked"));

const projectOf = (tx: ReadTx, id: ProjectId) => {
  const project = tx.table("projects").get(id);
  return project?.removedAt === undefined ? project : undefined;
};

const missing = () => refuse("not_found", "There is no such address.");
const goLive = () => refuse("paused", "Go live before turning on addresses or sending a test.");
const unavailable = () => refuse("unavailable", "Run notifications are unavailable.");

const badAddress = () =>
  refuse("invalid", "Use an allowed HTTPS address, or allow an HTTP address in your own network.");

const cannotOpen = () => refuse("unavailable", "Runvo can't open this address. Enter it again.");

function parseAddress(address: string) {
  if (!/^https?:\/\/[^\s\\#]+$/i.test(address)) return undefined;
  const url = URL.parse(address);
  return url && !url.username && !url.password && !address.split("/")[2]?.includes("@")
    ? url
    : undefined;
}

function view({
  sealed: _sealed,
  signing: _signing,
  revision: _revision,
  ...shown
}: SavedWebhook): WebhookView {
  return shown;
}

function changed(tx: Tx, clock: Clock, project: ProjectId) {
  tx.events.add({ at: clock.now(), about: { project }, is: "changed", data: { what: "projects" } });
}

function audit(
  tx: Tx,
  clock: Clock,
  who: Caller,
  action: `notification.webhook_${"save" | "switch" | "delete" | "test"}`,
  address: string,
) {
  tx.table("audit").add({
    id: clock.newId(),
    at: clock.now(),
    by: who.actor,
    entry: who.entry,
    ...(who.key && { key: who.key.name }),
    action,
    about: address,
    allowed: true,
  });
}

function add(
  tx: Tx,
  project: ProjectId,
  address: SavedWebhook,
  message: WebhookMessage,
  failures = 0,
  notBefore?: number,
) {
  tx.jobs.add({
    key: `webhook:${message.id}:${failures}`,
    notBefore,
    job: {
      do: "webhook",
      project,
      address: address.id,
      revision: address.revision,
      message,
      failures,
    },
  });
}

export function runWebhook(
  tx: Tx,
  clock: Clock,
  run: Row<"runs">,
  state: Exclude<WebhookMessage["state"], "test">,
) {
  if (paused(tx)) return;
  const project = projectOf(tx, run.project);
  if (!project?.webhooks?.length) return;
  const reason =
    run.trust === "trusted"
      ? state === "stopped"
        ? runStopText(tx, run)
        : state === "couldnt_check"
          ? causeOf(run, state)?.reason
          : undefined
      : undefined;
  const at = (state === "waiting" ? undefined : run.end) ?? clock.now();
  for (const address of project.webhooks) {
    if (!address.on || (address.pipelines !== "all" && !address.pipelines.includes(run.pipeline)))
      continue;
    if (state === "waiting" ? !address.waits : !address.endings.includes(state)) continue;
    add(tx, run.project, address, {
      id: clock.newId(),
      event: state === "waiting" ? "run_waits" : "run_ended",
      run: run.id,
      pipeline: run.facts.compiled.pipeline.name,
      project: project.name,
      state,
      at,
      ...(reason && { reason }),
    });
  }
}

export function secretWebhook(tx: Tx, clock: Clock, card: Row<"chat_secrets">) {
  if (paused(tx)) return;
  const destination = card.request.destination;
  const projects =
    destination.mode === "save"
      ? tx.table("projects").find({ id: destination.project })
      : tx.table("projects").find();
  for (const project of projects) {
    if (project.removedAt !== undefined) continue;
    for (const address of project.webhooks ?? []) {
      if (!address.on || !address.chatSecrets) continue;
      add(tx, project.id, address, {
        id: clock.newId(),
        event: "chat_needs_secret",
        state: "waiting",
        at: clock.now(),
        text:
          (card.conversation ? "The main agent needs a secret." : "A program needs a secret.") +
          " Open Runvo to give it. Telegram, Slack and email cannot receive secret answers.",
        path: card.conversation ? "/chat?conversation=" + card.conversation : "/inbox",
      });
    }
  }
}

export function webhookHandlers(
  { store, clock, vault, webhooks }: Ports,
  session?: string,
  keyUser?: string,
): Pick<
  Handles<"notification">,
  `notification.webhook_${"list" | "save" | "switch" | "delete" | "test"}`
> {
  const sessionProblem = (tx: ReadTx, write = true) => {
    if (!keyUser && (!session || (tx.table("sessions").get(session)?.until ?? 0) <= clock.now()))
      return refuse("signed_out", "Please sign in.");
    if (write && locked(tx)) return refuse("locked", "The app is locked.");
  };
  return {
    async "notification.webhook_list"(_who, { project }) {
      return store.read((tx) => {
        const problem = sessionProblem(tx, false);
        if (problem) return problem;
        const current = projectOf(tx, project);
        if (!current) return refuse("not_found", "There is no such project.");
        const pipelines = tx
          .table("pipelines")
          .find({ project })
          .filter((row) => row.removedAt === undefined)
          .map(({ id, name }) => ({ id, name }));
        return ok({
          addresses: (current.webhooks ?? []).map(view),
          pipelines,
          standby: paused(tx),
        });
      });
    },
    async "notification.webhook_save"(who, { project, id, address, ...input }) {
      const checked = store.read((tx) => {
        const problem = sessionProblem(tx);
        if (problem) return problem;
        const current = projectOf(tx, project);
        if (!current) return refuse("not_found", "There is no such project.");
        const before = current.webhooks?.find((row) => row.id === id);
        return id && !before ? missing() : ok(before);
      });
      if (!checked.ok) return checked;
      const before = checked.value;
      if (
        who.key?.may === "use_everything" &&
        (!before?.sealed ||
          address !== undefined ||
          input.sign !== !!before.signing ||
          input.ownNetwork !== before.ownNetwork ||
          (input.chatSecrets !== undefined && input.chatSecrets !== !!before.chatSecrets))
      )
        return refuse(
          "not_allowed",
          `The owner manages webhook credentials, network access and secret request notifications. Open /projects/${project}?webhook=${id ?? "new"}&draft=${encodeURIComponent(JSON.stringify(input))}#project-webhooks.`,
        );
      if (!vault || !webhooks) return unavailable();
      const addressId = before?.id ?? clock.newId();
      if (address === undefined && before && !before.sealed) return cannotOpen();
      let value = address;
      try {
        if (value === undefined && before?.sealed) value = vault.open(before.sealed, addressId, 1);
      } catch {
        return cannotOpen();
      }
      if (!value) return badAddress();
      const url = parseAddress(value);
      if (!url || !(await webhooks.valid(url, input.ownNetwork))) return badAddress();
      const signingSecret = input.sign && !before?.signing ? clock.secret() : undefined;
      let sealed: string;
      let signing: string | undefined;
      try {
        sealed = vault.seal(value, addressId, 1);
        signing = signingSecret
          ? vault.seal(signingSecret, `${addressId}/signing`, 1)
          : input.sign
            ? before?.signing
            : undefined;
      } catch {
        return unavailable();
      }
      return store.change((tx) => {
        const problem = sessionProblem(tx);
        if (problem) return problem;
        const current = projectOf(tx, project);
        if (!current) return refuse("not_found", "There is no such project.");
        const addresses = current.webhooks ?? [];
        const latest = addresses.find((row) => row.id === addressId);
        if (
          before &&
          (!latest || latest.revision !== before.revision || latest.sealed !== before.sealed)
        )
          return refuse("changed_meanwhile", "This address changed. Open it again.");
        if (!before && addresses.length >= 5)
          return refuse("not_allowed", "You can save up to five addresses for a project.");
        if (
          input.pipelines !== "all" &&
          input.pipelines.some((id) => {
            const row = tx.table("pipelines").get(id);
            return row?.project !== project || row.removedAt !== undefined;
          })
        )
          return refuse("invalid", "Choose pipelines in this project.");
        const chatSecrets = input.chatSecrets ?? latest?.chatSecrets;
        if (!input.endings.length && !input.waits && !chatSecrets)
          return refuse("invalid", "Choose when to send a notification.");
        const replaced =
          !latest ||
          address !== undefined ||
          input.ownNetwork !== latest.ownNetwork ||
          input.sign !== latest.sign ||
          !!chatSecrets !== !!latest.chatSecrets;
        const last = latest?.last;
        const next: SavedWebhook = {
          ...input,
          ...(chatSecrets !== undefined && { chatSecrets }),
          id: addressId,
          host: url.host,
          lastFour: value.slice(-4),
          sealed,
          signing,
          revision: (latest?.revision ?? 0) + Number(replaced),
          on: latest?.on ?? !paused(tx),
          ...(last && { last: replaced ? { ...last, retryAt: undefined } : last }),
        };
        tx.table("projects").replace(current, {
          ...current,
          webhooks: before
            ? addresses.map((row) => (row.id === addressId ? next : row))
            : [...addresses, next],
        });
        audit(tx, clock, who, "notification.webhook_save", addressId);
        changed(tx, clock, project);
        return ok(signingSecret ? { signingSecret } : {});
      });
    },
    async "notification.webhook_switch"(who, { project, id, on }) {
      return store.change((tx) => {
        const problem = sessionProblem(tx);
        if (problem) return problem;
        const current = projectOf(tx, project);
        const row = current?.webhooks?.find((item) => item.id === id);
        if (!current?.webhooks || !row) return missing();
        if (on && paused(tx)) return goLive();
        if (on && (!row.sealed || !vault || !webhooks)) return cannotOpen();
        if (row.on !== on) {
          const last = row.last && { ...row.last, retryAt: undefined };
          const next = { ...row, on, last, revision: row.revision + 1 };
          tx.table("projects").replace(current, {
            ...current,
            webhooks: current.webhooks.map((item) => (item === row ? next : item)),
          });
          changed(tx, clock, project);
        }
        audit(tx, clock, who, "notification.webhook_switch", id);
        return ok(null);
      });
    },
    async "notification.webhook_delete"(who, { project, id }) {
      return store.change((tx) => {
        const problem = sessionProblem(tx);
        if (problem) return problem;
        const current = projectOf(tx, project);
        if (!current?.webhooks?.some((row) => row.id === id)) return missing();
        tx.table("projects").replace(current, {
          ...current,
          webhooks: current.webhooks.filter((row) => row.id !== id),
        });
        audit(tx, clock, who, "notification.webhook_delete", id);
        changed(tx, clock, project);
        return ok(null);
      });
    },
    async "notification.webhook_test"(who, { project, id }) {
      return store.change((tx) => {
        const problem = sessionProblem(tx);
        if (problem) return problem;
        if (paused(tx)) return goLive();
        const current = projectOf(tx, project);
        const address = current?.webhooks?.find((row) => row.id === id);
        if (!current || !address) return missing();
        if (!address.on) return refuse("paused", "Turn on this address before sending a test.");
        add(tx, project, address, {
          id: clock.newId(),
          event: "test",
          run: null,
          pipeline: null,
          project: current.name,
          state: "test",
          at: clock.now(),
        });
        audit(tx, clock, who, "notification.webhook_test", id);
        changed(tx, clock, project);
        return ok(null);
      });
    },
  };
}

function destination(tx: ReadTx, job: Delivery) {
  const row = projectOf(tx, job.project)?.webhooks?.find((entry) => entry.id === job.address);
  return row?.on &&
    row.revision === job.revision &&
    (job.message.event !== "chat_needs_secret" || row.chatSecrets)
    ? row
    : undefined;
}

export async function sendWebhook(
  { store, clock, webhooks, vault }: Ports,
  job: Delivery,
  task: PushTask,
) {
  const ready = store.read((tx) => ({
    address: destination(tx, job),
    locked: locked(tx),
    paused: paused(tx),
  }));
  const { address } = ready;
  if (!address || ready.paused) return task.done();
  if (ready.locked) return task.again(60_000);
  let waitForUnlock = false;
  const allowed = () =>
    store.read((tx) => {
      const active = !paused(tx) && Boolean(destination(tx, job));
      waitForUnlock = active && locked(tx);
      return active && !waitForUnlock;
    });
  let status: WebhookResult["status"] | "cancelled" = "blocked";
  try {
    if (webhooks && vault) {
      const url = parseAddress(vault.open(address.sealed, address.id, 1));
      const signing = address.signing && vault.open(address.signing, `${address.id}/signing`, 1);
      const message = job.message;
      let safe = message;
      if ("run" in message && message.run && message.reason) {
        const { run, reason } = message;
        safe = store.read((tx) => ({
          ...message,
          reason: explainerMask(tx, vault)(maskRunText(tx, vault, run)(reason)),
        }));
      }
      if (url)
        status = await webhooks.send(
          url,
          address.ownNetwork,
          safe,
          job.project,
          signing,
          allowed,
          job.failures,
        );
    }
  } catch {
    // Opening a foreign or damaged secret can never start a request.
  }
  if (status === "cancelled") return waitForUnlock ? task.again(60_000) : task.done();
  const at = clock.now();
  const delay =
    status === "no_answer" ||
    status === 429 ||
    (typeof status === "number" && status >= 500 && status < 600)
      ? retryAfter[job.failures]
      : undefined;
  const last = { at, status, ...(delay !== undefined && { retryAt: at + delay }) };
  task.done((tx) => {
    const project = projectOf(tx, job.project);
    const current = destination(tx, job);
    if (!project?.webhooks || !current || paused(tx)) return;
    tx.table("projects").replace(project, {
      ...project,
      webhooks: project.webhooks.map((row) => (row.id === current.id ? { ...current, last } : row)),
    });
    if (delay !== undefined)
      add(tx, job.project, current, job.message, job.failures + 1, at + delay);
    changed(tx, clock, job.project);
  });
}
