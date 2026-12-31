import { type Operations, type WebCall, webCallSettings } from "@runvo/api";
import {
  type Caller,
  maskToolTokens,
  ok,
  pipelineText,
  reached,
  refuse,
  type TriggerId,
  trustRules,
  type Value,
} from "@runvo/core";
import type { Ports, ReadTx, Row, Tx, Vault } from "@runvo/ports";
import type { Services } from "../interfaces";
import { ownerOf } from "../people";
import { projectOf } from "../projects";
import { startRun } from "../starts/request";
import { changed } from "../system";
import { canStartRunTrigger, launchRunTrigger } from "./run";
import { isTextReview } from "./text-review";

const KEEP_BODY = 14 * 24 * 60 * 60_000;
const DUMMY = "0".repeat(64);

function settingsOf(raw: Record<string, unknown>) {
  const parsed = webCallSettings.strip().safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "name")
      return refuse("invalid", "Give this web call a name of up to 100 characters.");
    if (field === "paths")
      return refuse("invalid", "Use a field path like issue.title for each mapping.");
    return refuse("invalid", "Check the web call settings.");
  }
  const { name, proof = "bearer", outside = true, paths = {}, rotate = false } = parsed.data;
  return ok({ settings: { name, proof, outside, paths }, rotate });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function webCalls(tx: ReadTx, trigger: Row<"triggers">): WebCall[] {
  const rows = tx
    .table("start_requests")
    .find({ httpTrigger: trigger.id })
    .sort((a, b) => b.at - a.at);
  return rows
    .filter((row, index) => index < 10 || row.state === "held")
    .map((row) => ({
      id: row.id,
      at: row.at,
      state: row.state,
      run: row.run,
      event: row.githubEvent,
      reason: row.problem ?? row.reason,
      ...((row.state === "held" || row.state === "checking") &&
        isTextReview(row) && { textReview: true }),
      ...(row.state === "held" && { inputs: row.inputs, canStart: canRelease(row, trigger) }),
    }));
}

function canRelease(row: Row<"start_requests">, trigger: Row<"triggers"> | undefined) {
  if (row.githubEvent) return !isTextReview(row) && row.githubPaused === true;
  return (
    row.httpPaused === true &&
    trigger?.settings.outside === false &&
    trustRules.of(row.origin).trust === "trusted"
  );
}

export function discardOrStart(
  ports: Ports,
  services: Services,
  who: Caller,
  { ids, start }: Operations["start.release"]["in"],
) {
  const { store, clock } = ports;
  return store.change((tx) => {
    const requests = [...new Set(ids)].map((id) => tx.table("start_requests").get(id));
    for (const row of requests) {
      const triggerId = row?.httpTrigger ?? row?.runTrigger;
      if (!triggerId || row?.state !== "held")
        return refuse("not_found", "This request is no longer held.");
      if (
        row.outside &&
        (who.key ||
          !("user" in who.actor) ||
          ownerOf(tx)?.id !== who.actor.user ||
          (who.entry !== "app" && who.entry !== "public_app"))
      )
        return refuse("not_allowed", "Answer this event in the app.");
      if (isTextReview(row)) return refuse("not_allowed", "Answer this event in the Inbox.");
      const trigger = tx.table("triggers").get(triggerId);
      if (start && !trigger?.on) return refuse("not_allowed", "Switch on the trigger first.");
      if (start && !(row.runTrigger ? canStartRunTrigger(row) : canRelease(row, trigger)))
        return refuse("not_allowed", "This request can only be discarded.");
    }
    for (const row of requests) {
      if (!row) continue;
      if (!start) {
        tx.table("start_requests").replace(row, {
          ...row,
          state: "refused",
          reason: undefined,
          problem: "Discarded.",
        });
        continue;
      }
      const pending = {
        ...row,
        state: "pending" as const,
        reason: undefined,
        httpPaused: undefined,
        runPaused: undefined,
        repo: undefined,
        ref: undefined,
        connection: undefined,
        connectionId: undefined,
        connectionVersion: undefined,
        commit: undefined,
        checkoutFile: undefined,
        checkStep: undefined,
        checkTry: undefined,
        checkRound: (row.checkRound ?? 0) + 1,
        checkExecution: undefined,
        checkAdmitted: undefined,
        checkPublished: undefined,
        origin: { ...row.origin, code: { none: true as const } },
      };
      if (row.githubEvent) {
        tx.table("start_requests").replace(row, {
          ...pending,
          githubPaused: undefined,
          githubTapped: true,
        });
        tx.jobs.add({
          key: `github_dispatch:${row.id}:${clock.newId()}`,
          job: { do: "github_dispatch", start: row.id },
        });
        continue;
      }
      tx.table("start_requests").replace(row, pending);
      if (row.runTrigger) {
        launchRunTrigger(tx, clock, services, pending, true);
        continue;
      }
      const result = startRun(tx, clock, services, { ...pending, tapped: true });
      if (!result.ok) {
        const current = tx.table("start_requests").get(row.id) ?? pending;
        tx.table("start_requests").replace(current, {
          ...current,
          state: "refused",
          problem: result.problems[0]?.text,
        });
      }
    }
    changed(tx, clock.now(), "triggers");
    return ok(null);
  });
}

export function jsonObject(
  body: string,
  parse: (text: string) => unknown = JSON.parse,
): Record<string, unknown> | undefined {
  try {
    const value = parse(body);
    return object(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function utf8(body: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return "";
  }
}

export function bodyMask(tx: ReadTx, vault: Vault, proof: string[]) {
  const secrets = [...tx.table("secrets").find(), ...tx.table("connections").find()].filter(
    (item) => item.problem !== "Enter it again.",
  );
  const values = secrets.flatMap(({ id, version, sealed, old }) =>
    [...old, ...(sealed ? [{ version, sealed }] : [])].map((item) =>
      vault.open(item.sealed, id, item.version),
    ),
  );
  for (const { id, httpProof } of tx.table("triggers").find()) {
    if (httpProof) values.push(vault.open(httpProof.sealed, id, httpProof.version));
  }
  const mask = vault.mask([...values, ...proof]);
  return (text: string) => mask.text(maskToolTokens(text));
}

/** Mask decoded strings without walking a caller-controlled stack. */
export function maskedBody(text: string, mask: (text: string) => string) {
  return text.replace(
    /"(?:[^"\\]|\\[\s\S])*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null/gi,
    (token) => {
      const quoted = token.startsWith('"');
      const value: string = quoted ? JSON.parse(token) : token;
      const hidden = mask(value);
      return quoted || hidden !== value ? JSON.stringify(hidden) : token;
    },
  );
}

function inputPath(body: unknown, path: string[]) {
  let value = body;
  for (const part of path)
    value = object(value) && Object.hasOwn(value, part) ? value[part] : undefined;
  return value;
}

function suppliedInputs(
  pipeline: Row<"pipeline_versions">["compiled"]["pipeline"],
  body: Record<string, unknown>,
  paths: Record<string, string>,
  mask?: (text: string) => string,
) {
  const supplied: Record<string, Value> = {};
  for (const [name, rule] of Object.entries(pipeline.inputs ?? {})) {
    const mapped = Object.hasOwn(paths, name) ? paths[name] : undefined;
    const value = inputPath(body, mapped?.split(".") ?? [name]);
    if (value === undefined) continue;
    if (
      !(
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      ) ||
      typeof value !== rule.type
    )
      return refuse("invalid", `Input "${name}" needs a ${rule.type}.`);
    if (mask && mask(String(value)) !== String(value))
      return refuse("invalid", `Input "${name}" contains a credential and cannot be saved.`);
    Object.defineProperty(supplied, name, { value, enumerable: true });
  }
  return ok(supplied);
}

export function makeHttp({ store, clock, vault, hooksAddress }: Ports, all: () => Services) {
  return {
    address: hooksAddress,
    save(
      who: Caller,
      { id, pipeline: pipelineId, on, settings: raw }: Operations["trigger.save"]["in"],
    ) {
      const parsed = settingsOf(raw);
      if (!parsed.ok) return parsed;
      if (!vault) return refuse("unavailable", "The master key is unavailable.");
      const { settings, rotate } = parsed.value;
      return store.change((tx) => {
        const pipeline = tx.table("pipelines").get(pipelineId);
        if (!pipeline || pipeline.removedAt !== undefined || !projectOf(tx, pipeline.project))
          return refuse("not_found", "There is no such pipeline.");
        const before = id ? tx.table("triggers").get(id) : undefined;
        if (
          id &&
          (!before ||
            before.kind !== "http" ||
            before.removedAt !== undefined ||
            before.pipeline !== pipelineId)
        )
          return refuse("not_found", "There is no such web call.");
        const rules =
          tx.table("pipeline_versions").get(`${pipelineId}/${pipeline.version}`)?.compiled.pipeline
            .inputs ?? {};
        const savedPaths = before && settingsOf(before.settings);
        if (
          Object.entries(settings.paths).some(
            ([name, path]) =>
              !Object.hasOwn(rules, name) &&
              !(
                rotate &&
                savedPaths?.ok &&
                Object.hasOwn(savedPaths.value.settings.paths, name) &&
                savedPaths.value.settings.paths[name] === path
              ),
          )
        )
          return refuse("invalid", "Map only inputs that belong to this pipeline.");

        const triggerId = before?.id ?? (clock.newId() as TriggerId);
        const credential =
          rotate || !before?.httpProof || before.settings.proof !== settings.proof
            ? clock.secret()
            : undefined;
        const version = (before?.httpProof?.version ?? 0) + 1;
        const row: Row<"triggers"> = {
          id: triggerId,
          pipeline: pipelineId,
          project: pipeline.project,
          kind: "http",
          revision: (before?.revision ?? 0) + 1,
          on: on ?? before?.on ?? true,
          settings,
          by: before?.by ?? who.actor,
          httpProof: credential
            ? { sealed: vault.seal(credential, triggerId, version), version }
            : before?.httpProof,
        };
        if (before) tx.table("triggers").replace(before, row);
        else tx.table("triggers").add(row);
        changed(tx, clock.now(), "triggers", who.actor);
        return ok({ row, credential });
      });
    },

    arrive(
      triggerId: TriggerId,
      key: string | undefined,
      body: Uint8Array,
      verify: (mode: "bearer" | "hmac", secret: string) => boolean,
      proof: string[],
    ) {
      const { system } = all();
      const accepted = store.read((tx) => {
        const trigger = tx.table("triggers").get(triggerId);
        const pipeline = trigger && tx.table("pipelines").get(trigger.pipeline);
        const proofBox = trigger?.httpProof;
        let secret: string | undefined;
        if (
          vault &&
          proofBox &&
          trigger?.kind === "http" &&
          trigger.on &&
          trigger.removedAt === undefined &&
          pipeline?.removedAt === undefined &&
          pipeline &&
          !system.standby() &&
          !system.locked()
        ) {
          try {
            secret = vault.open(proofBox.sealed, triggerId, proofBox.version);
          } catch {
            // A trigger with a missing credential uses the same public reply.
          }
        }
        if (
          !verify(trigger?.settings.proof === "hmac" ? "hmac" : "bearer", secret ?? DUMMY) ||
          !secret ||
          !vault ||
          !trigger ||
          !pipeline
        )
          return undefined;
        const id = `http:${triggerId}:${key ?? clock.newId()}`;
        if (tx.table("start_requests").get(id)) return { id };
        const settings = settingsOf(trigger.settings);
        if (!settings.ok) throw new Error("Invalid saved web call settings.");
        const text = utf8(body);
        const json = jsonObject(text);
        const saved = tx.table("pipeline_versions").get(`${pipeline.id}/${pipeline.version}`);
        let event: Omit<Row<"trigger_events">, "id"> = {};
        let inputs: Record<string, Value> = {};
        if (!json) event.problem = "Send a JSON object as the body.";
        else if (!saved) event.problem = "The pipeline is unavailable.";
        else {
          try {
            const mask = bodyMask(tx, vault, [...proof, secret]);
            event = { payload: maskedBody(text, mask) };
            const checked = suppliedInputs(
              saved.compiled.pipeline,
              json,
              settings.value.settings.paths,
              mask,
            );
            if (checked.ok) inputs = checked.value;
            else event.problem = checked.problems[0]?.text ?? "Check the inputs.";
          } catch {
            event = { problem: "Runvo could not safely save this body." };
          }
        }
        return { id, trigger, pipeline, event, inputs, outside: settings.value.settings.outside };
      });
      if (!accepted) return undefined;
      if (!accepted.trigger) return accepted.id;
      const { id, trigger, pipeline, event, inputs, outside } = accepted;
      const at = clock.now();
      store.change((tx) => {
        if (tx.table("start_requests").get(id)) return;
        tx.table("start_requests").add({
          id,
          startKey: id,
          httpTrigger: triggerId,
          pipeline: pipeline.id,
          version: pipeline.version,
          at,
          inputs,
          by: { service: "trigger", id: triggerId },
          untapped: true,
          state: "pending",
          origin: {
            starter: "authenticated",
            code: { none: true },
            text: outside ? [{ by: "stranger" }] : [],
          },
          ...(system.pausedAt(trigger.project, at) && { httpPaused: true }),
        });
        tx.table("trigger_events").add({ id, ...event });
        tx.jobs.add({ key: `dispatch:${id}`, job: { do: "http_dispatch", start: id } });
        tx.jobs.add({
          key: `expire:${id}`,
          notBefore: at + KEEP_BODY,
          job: { do: "http_expire", start: id },
        });
        changed(tx, at, "triggers");
      });
      reached("server.http_saved");
      return id;
    },

    dispatch(id: string) {
      const services = all();
      const dispatched = store.change((tx) => {
        const row = tx.table("start_requests").get(id);
        if (!row?.httpTrigger || row.state !== "pending") return false;
        const trigger = tx.table("triggers").get(row.httpTrigger);
        const pipeline = tx.table("pipelines").get(row.pipeline);
        const saved = tx.table("pipeline_versions").get(`${row.pipeline}/${row.version}`);
        const now = clock.now();
        const finish = (patch: Partial<Row<"start_requests">>) =>
          tx.table("start_requests").replace(row, { ...row, ...patch });
        changed(tx, now, "triggers");
        if (!trigger?.on)
          return finish({ state: "refused", problem: "The web call was switched off." });
        if (!pipeline || pipeline.removedAt !== undefined || !saved)
          return finish({ state: "refused", problem: "The pipeline is unavailable." });
        const paused =
          row.httpPaused ||
          services.system.pausedAt(pipeline.project, row.at) ||
          services.system.pausedAt(pipeline.project, now);
        const event = tx.table("trigger_events").get(id);
        if (event?.problem || event?.payload === undefined)
          return finish({
            state: "refused",
            problem: event?.problem ?? "Send a JSON object as the body.",
          });
        let supplied = row.inputs;
        if (row.httpPaths) {
          // Pending deliveries saved before inputs were mapped at receipt.
          const body = jsonObject(event.payload);
          if (!body)
            return finish({ state: "refused", problem: "Send a JSON object as the body." });
          const checked = suppliedInputs(saved.compiled.pipeline, body, row.httpPaths);
          if (!checked.ok)
            return finish({
              state: "refused",
              problem: checked.problems[0]?.text ?? "Check the inputs.",
            });
          supplied = checked.value;
        }
        const checked = pipelineText.inputs(saved.compiled.pipeline, supplied);
        if (!checked.ok)
          return finish({
            state: "refused",
            problem: checked.problems[0]?.text ?? "Check the inputs.",
          });
        const inputs = checked.value;
        if (paused) {
          const trust = trustRules.of(row.origin);
          return finish({
            state: "held",
            inputs,
            httpPaused: true,
            reason:
              trust.trust === "trusted"
                ? "Runvo was paused."
                : `Runvo was paused. ${trust.because}`,
          });
        }
        const result = startRun(
          tx,
          clock,
          services,
          { ...row, inputs, tapped: false },
          row.version,
        );
        if (!result.ok) {
          const current = tx.table("start_requests").get(id) ?? row;
          if (current.state === "pending")
            return finish({ state: "refused", problem: result.problems[0]?.text });
        }
        return true;
      });
      if (dispatched) reached("server.start_saved");
    },

    expire(id: string) {
      store.change((tx) => {
        const row = tx.table("start_requests").get(id);
        if (!row?.httpTrigger || row.at + KEEP_BODY > clock.now()) return;
        tx.table("trigger_events").remove(id);
        tx.table("start_requests").replace(row, {
          ...row,
          httpPaths: undefined,
          inputs: {},
          ...((row.state === "pending" || row.state === "held") && {
            state: "refused",
            httpPaused: undefined,
            reason: undefined,
            problem: "The web call expired before it could start.",
          }),
          ...(row.state === "checking" && { checkStopping: true }),
        });
        if (row.state === "checking")
          tx.jobs.add({ key: `check_start:${id}`, job: { do: "check_start", start: id } });
        changed(tx, clock.now(), "triggers");
      });
    },
  };
}
