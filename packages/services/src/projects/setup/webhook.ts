import type { SetupWebhook } from "@runvo/api";
import type { TriggerId } from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import type { PushTask } from "../../notifications";
import { githubApi } from "../../triggers/github-provider";
import { record } from "../../triggers/provider";

export const hookEvents = ["pull_request"];
const events = hookEvents;

const permission =
  "The GitHub connection needs Webhooks write permission (write:repo_hook for a classic token). To install it by hand, use Make new secret in Project → Triggers.";

const keyOf = (id: TriggerId) => `setup_webhook:${id}`;

export const missingPublicHook =
  "On a Runvo server using Tailscale Funnel, run ./hooks on. Otherwise, expose the webhook listener publicly and set RUNVO_HOOKS_ADDRESS to that address.";

export function publicHookOrigin(ports: Ports) {
  const address = ports.publicHooksAddress ? ports.publicHooksAddress() : ports.hooksAddress;
  const url = address && URL.parse(address);
  if (
    url &&
    /^https?:$/.test(url.protocol) &&
    !/(^|\.)localhost\.?$|^127\.|^\[::1\]$/i.test(url.hostname)
  )
    return address;
}

function hookAddress(ports: Ports, id: TriggerId) {
  const origin = publicHookOrigin(ports);
  return origin && `${origin.replace(/\/$/, "")}/hooks/${id}`;
}

export function hookView(ports: Ports, tx: ReadTx, row: Row<"triggers">): SetupWebhook {
  const address = hookAddress(ports, row.id);
  if (!address) return { state: "manual", events, reason: missingPublicHook };
  const delivery = row.githubDelivery;
  if (
    delivery &&
    row.httpProof?.version === delivery.proofVersion &&
    address === delivery.origin + "/hooks/" + row.id
  )
    return { state: "connected", address, events };
  const saved = record(tx.table("settings").get(keyOf(row.id))?.value);
  const connection = tx
    .table("connections")
    .find({ kind: "github", name: String(row.settings.connection), on: true })
    .find((item) => item.removedAt === undefined);
  if (!connection)
    return {
      state: "manual",
      address,
      events,
      reason: "Choose an active GitHub connection for this webhook.",
    };
  if (
    saved.address === address &&
    saved.revision === row.githubRevision &&
    saved.connection === connection?.id &&
    saved.version === connection?.version
  ) {
    if (saved.state === "connected") return { state: "connected", address, events };
    if (typeof saved.reason === "string")
      return { state: "manual", address, events, reason: saved.reason };
  }
  return { state: "pending", address, events };
}

export function queueHook(ports: Ports, tx: Tx, row: Row<"triggers">) {
  if (!hookAddress(ports, row.id)) return;
  tx.jobs.add({ key: keyOf(row.id), job: { do: "setup_webhook", trigger: row.id } });
}

export async function syncHook(ports: Ports, id: TriggerId, task: PushTask, tries: number) {
  const { store, vault, clock } = ports;
  const address = hookAddress(ports, id);
  if (!vault || !address) return task.done();
  const snapshot = (tx: ReadTx) => {
    const row = tx.table("triggers").get(id);
    if (row?.kind !== "github" || !row.on || row.removedAt !== undefined || !row.httpProof) return;
    const pipeline = tx.table("pipelines").get(row.pipeline);
    if (
      !pipeline ||
      pipeline.removedAt !== undefined ||
      tx.table("projects").get(row.project)?.removedAt !== undefined
    )
      return;
    const { connection, repository } = row.settings;
    if (typeof repository !== "string" || typeof connection !== "string") return;
    const credentials = tx
      .table("connections")
      .find({ kind: "github", name: connection, on: true })
      .find((item) => item.removedAt === undefined);
    if (!credentials) return;
    return { row, credentials, repository, proof: row.httpProof };
  };
  const initial = store.read(snapshot);
  if (!initial) return task.done();
  const { row, credentials, repository, proof } = initial;
  const current = (tx: ReadTx) => {
    const found = snapshot(tx);
    return (
      found?.row.githubRevision === row.githubRevision &&
      found?.credentials.id === credentials.id &&
      found?.credentials.version === credentials.version &&
      hookAddress(ports, id) === address
    );
  };

  const finish = (state: "connected" | "manual", reason?: string) =>
    task.done((tx) => {
      if (!current(tx)) {
        const next = snapshot(tx);
        if (next) queueHook(ports, tx, next.row);
        return;
      }
      const table = tx.table("settings");
      const value = {
        state,
        reason,
        address,
        revision: row.githubRevision,
        connection: credentials.id,
        version: credentials.version,
      };
      const before = table.get(keyOf(id));
      if (before && Bun.deepEquals(before.value, value)) return;
      const setting = { id: keyOf(id), value };
      if (before) table.replace(before, setting);
      else table.add(setting);
      tx.events.add({
        at: clock.now(),
        about: { project: row.project },
        is: "changed",
        data: { what: "triggers" },
      });
    });

  let token: string;
  let secret: string;
  try {
    token = vault.open(credentials.sealed, credentials.id, credentials.version);
    secret = vault.open(proof.sealed, id, proof.version);
  } catch {
    return finish("manual", "The GitHub connection or webhook secret could not be opened.");
  }

  const endpoint = `${githubApi(credentials.address)}/repos/${repository}/hooks`;
  const signal = AbortSignal.timeout(8000);
  const call = (path: string, method = "GET", body?: object) =>
    fetch(endpoint + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        ...(body && { "Content-Type": "application/json" }),
      },
      redirect: "error",
      signal,
      ...(body && { body: JSON.stringify(body) }),
    });

  const retry = () =>
    tries >= 5
      ? finish("manual", "GitHub did not confirm the webhook. Save setup again to retry.")
      : task.again(10_000);

  const permissionDenied = (response: Response) =>
    [401, 403, 404].includes(response.status) &&
    !response.headers.has("retry-after") &&
    response.headers.get("x-ratelimit-remaining") !== "0";
  try {
    const matching: { id: number; active: boolean; events: unknown }[] = [];
    for (let page = 1; ; page++) {
      const response = await call(`?per_page=100&page=${page}`);
      if (!response.ok) return permissionDenied(response) ? finish("manual", permission) : retry();
      const data: unknown = await response.json();
      if (!Array.isArray(data)) return retry();
      for (const item of data) {
        const hook = record(item);
        if (
          record(hook.config).url === address &&
          typeof hook.id === "number" &&
          Number.isSafeInteger(hook.id)
        )
          matching.push({ id: hook.id, active: hook.active === true, events: hook.events });
      }
      if (data.length < 100) break;
    }
    if (matching.length > 1)
      return finish(
        "manual",
        "GitHub already has multiple hooks for this address. Keep one in the repository's Webhooks settings.",
      );
    if (!store.read(current)) return task.again(1000);
    const config = { url: address, content_type: "json", insecure_ssl: "0", secret };
    const found = matching[0];
    if (
      found?.active &&
      Bun.deepEquals(found.events, events) &&
      store.read((tx) => hookView(ports, tx, row).state === "connected")
    )
      return finish("connected");
    const response =
      found === undefined
        ? await call("", "POST", { name: "web", active: true, events, config })
        : await call(`/${found.id}`, "PATCH", { active: true, events, config });
    if (response.ok) return finish("connected");
    return permissionDenied(response) ? finish("manual", permission) : retry();
  } catch {
    return retry();
  }
}
