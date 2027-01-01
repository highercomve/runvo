import { createHash } from "node:crypto";
import type { ExecutionId, FileId, LogLine } from "@runvo/core";
import { notBuilt, ok, refuse } from "@runvo/core";
import type { Backend } from "@runvo/ports";
import {
  type ExecutionFacts,
  type LaunchSpec,
  RUNNER_PROTOCOL_VERSION,
  type RunnerRequests,
} from "@runvo/protocol";

import { fakeShim } from "./runner";

type Execution = {
  spec: LaunchSpec;
  facts: ExecutionFacts;
  log: LogLine[];
  output: string;
  fenced: boolean;
  files: "none" | "copy" | FileId;
};

/**
 * A runner without Docker. A launched script runs until the test calls `end`. It keeps the promises
 * of CONTRACTS 1: one start per launch, Stop is a fence.
 */
export function fakeBackend(): Backend & {
  executions: Map<ExecutionId, Execution>;
  shims: Map<ExecutionId, ReturnType<typeof fakeShim>>;
  asked: { request: string; what: unknown[] }[];
  liveClaims: Map<string, string>;
  runningOriginals: Set<string>;
  /** The attachments in the agents' private folders: `<conversation>/<message>/<name>`. */
  attached: Map<string, Uint8Array>;
  /** The script writes a line. */
  say(execution: ExecutionId, text: string, stream?: "out" | "err"): void;
  end(
    execution: ExecutionId,
    how: { success: boolean; output?: string; reason?: string } | "unknown",
  ): void;
  /** Saves the checkpoint event while leaving the container running until `end`. */
  holdCheckpointExit(execution: ExecutionId): void;
  /** The next answer to this request is lost: "before" it was done, or "after". */
  lose(request: keyof RunnerRequests, when: "before" | "after"): void;
  /** Everything fails until it is on again. */
  power(on: boolean): void;
} {
  const executions = new Map<ExecutionId, Execution>();
  const shims = new Map<ExecutionId, ReturnType<typeof fakeShim>>();
  const asked: { request: string; what: unknown[] }[] = [];
  const epochs = new Map<string, number>();
  const keys = new Map<string, ExecutionId>();
  const startKeys = new Map<string, string | undefined>();
  const liveClaims = new Map<string, string>();
  const runningOriginals = new Set<string>();
  const heldCheckpoints = new Set<ExecutionId>();
  const listeners = new Set<(now: boolean) => void>();
  /** Stopped before they were ever launched: they never start. */
  const fencedBefore = new Set<ExecutionId>();
  const losses: { request: string; when: "before" | "after" }[] = [];
  const attached = new Map<string, Uint8Array>();
  const attaching = new Map<string, Uint8Array>();
  let up = true;
  let lockedBy: string | undefined;
  const over = (e: Execution, ending: ExecutionFacts["ending"]) => {
    e.facts = {
      ...e.facts,
      state: "over",
      log: "complete",
      result: ending?.known && ending.success ? "complete" : "none",
      ...(ending && { ending }),
    };
  };

  const find = (id: ExecutionId): Execution => {
    const e = executions.get(id);
    if (!e) throw new Error(`unknown execution ${id}`);
    return e;
  };
  const answers: Partial<RunnerRequests> = {
    async launch(spec) {
      const key = `${spec.owner}/${spec.epoch}/${spec.attempt ?? ""}/${spec.generation}`;
      const before = executions.get(keys.get(key) ?? spec.execution);
      if (before) return { admitted: true, facts: before.facts };
      if (lockedBy) return { admitted: false, why: "locked", again: false };
      if (startKeys.has(spec.startKey) && startKeys.get(spec.startKey) !== spec.run)
        return { admitted: false, why: "other_run", again: false };
      if (fencedBefore.has(spec.execution))
        return {
          admitted: true,
          facts: {
            execution: spec.execution,
            state: "never_started",
            why: "stopped",
            log: "complete",
            result: "none",
            spool: "complete",
          },
        };
      if (spec.epoch < (epochs.get(spec.owner) ?? 0))
        return { admitted: false, why: "old_epoch", again: false };
      if (spec.files.goOnWith && executions.get(spec.files.goOnWith)?.files !== "copy") {
        const facts: ExecutionFacts = {
          execution: spec.execution,
          state: "never_started",
          why: "The step's input files are missing.",
          final: true,
          log: "complete",
          result: "none",
          spool: "complete",
        };
        executions.set(spec.execution, {
          spec,
          log: [],
          output: "",
          fenced: true,
          files: "none",
          facts,
        });
        return { admitted: true, facts };
      }
      keys.set(key, spec.execution);
      startKeys.set(spec.startKey, spec.run);
      executions.set(spec.execution, {
        spec,
        log: [],
        output: "",
        fenced: false,
        files: "copy",
        facts: { execution: spec.execution, state: "running", log: 0, result: "none", spool: 0 },
      });
      if (spec.agent)
        shims.set(
          spec.execution,
          fakeShim((event) => {
            const e = find(spec.execution);
            if (
              event.is === "finished" ||
              event.is === "checkpoint_failed" ||
              (event.is === "checkpointed" && !heldCheckpoints.has(spec.execution))
            ) {
              if (event.is === "finished") e.output = event.output;
              over(e, {
                known: true,
                success: event.is === "finished",
                endedBeforeSignal: true,
                ...(event.is !== "finished" && { reason: event.is }),
              });
            }
            e.facts = { ...e.facts, spool: e.facts.state === "over" ? "complete" : event.number };
          }),
        );
      return { admitted: true };
    },
    async stop(id, reason) {
      const e = executions.get(id);
      if (!e) fencedBefore.add(id);
      if (e && !e.fenced) {
        e.fenced = true;
        if (e.facts.state === "running")
          over(e, { known: true, success: false, endedBeforeSignal: false, reason });
      }
      return { confirmed: true };
    },
    async raise_epoch({ owner, epoch }) {
      epochs.set(owner, Math.max(epoch, epochs.get(owner) ?? 0));
      return { confirmed: true };
    },
    async lock(reason) {
      lockedBy = reason;
      for (const e of executions.values())
        if (e.facts.state === "running")
          over(e, { known: true, success: false, endedBeforeSignal: false, reason: "locked" });
      return { confirmed: true };
    },
    async claim_live(firstOriginal, originals) {
      for (const orig of originals) {
        if (runningOriginals.has(orig))
          return refuse(
            "not_allowed",
            `The original installation still has a container on this machine. Run ./setup stop ${orig} in its folder.`,
          );
      }
      const holder = liveClaims.get(firstOriginal);
      if (holder && holder !== "self")
        return refuse("not_allowed", "Another copy is already live for this installation.");
      liveClaims.set(firstOriginal, "self");
      return ok({ container: `runvo-live-${firstOriginal}` });
    },
    async release_live(firstOriginal) {
      if (liveClaims.get(firstOriginal) === "self") liveClaims.delete(firstOriginal);
      return null;
    },
    inspect: async (id) =>
      executions.get(id)?.facts ??
      (fencedBefore.has(id)
        ? {
            execution: id,
            state: "never_started",
            log: "complete",
            result: "none",
            spool: "complete",
          }
        : null),
    list: async () => [...executions.values()].map((e) => e.facts),
    usage: async () => ({
      diskFreeMb: 100_000,
      memoryFreeMb: 10_000,
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      ...(lockedBy !== undefined && { locked: lockedBy }),
    }),
    versions: async () => ({
      runner: { version: "1.0.0" },
      proxy: { version: "1.0.0" },
      agents: {
        claude: { version: "1.0.1" },
        codex: { version: "1.0.2" },
        agy: { version: "1.0.3" },
      },
      tools: {
        gh: { image: "sha256:gh", version: { version: "1.0.4" } },
        glab: { image: "sha256:glab", version: { version: "1.0.5" } },
      },
      docker: { version: "1.0.6" },
      tailscale: { version: "1.0.7" },
    }),
    collect: async (id) =>
      find(id).facts.state === "over"
        ? ok({ output: find(id).output, artifacts: [] })
        : refuse("unavailable", "It is still running."),
    async publish(id, as, epoch) {
      const e = find(id);
      if (epoch.epoch < (epochs.get(epoch.owner) ?? 0))
        return refuse("changed_meanwhile", "This step was restarted.");
      if (e.files !== "copy" && e.files !== as)
        return refuse("invalid", "The files are already elsewhere.");
      e.files = as;
      return ok({
        hash: `hash of ${as}`,
        ...(e.spec.files.trackChanges && {
          changedPaths: createHash("sha256").digest("hex"),
        }),
      });
    },
    async take_back(from, to) {
      const e = find(to);
      if (e.files === from) e.files = "copy";
      return ok(null);
    },
    copy: async () => ok(null),
    delete_files: async () => null,
    async cleanup(id, _disposition, keep) {
      const e = executions.get(id);
      if (e?.facts.state === "running") throw new Error("cleaning up a running execution");
      if (e) {
        e.facts = { ...e.facts, log: "lost", result: "lost", spool: "lost", cleaned: true };
        if (keep !== "files" && e.files === "copy") e.files = "none";
      }
      return null;
    },
    prepare_image: async (name) =>
      name.includes("missing")
        ? refuse("not_found", `There is no image ${name}.`)
        : ok({ digest: `${name.split(":")[0]}@sha256:${"a".repeat(64)}`, user: "", volumes: [] }),
    async attach({ conversation, message, files }, piece) {
      const root = `${conversation}/${message}`;
      const target = piece && files[piece.file];
      if (attached.has(`${root}/${files[0]?.name}`)) return ok({});
      if (target) {
        const before = attaching.get(`${root}/${target.name}`) ?? new Uint8Array();
        attaching.set(
          `${root}/${target.name}`,
          Buffer.concat([before.subarray(0, piece.from), Buffer.from(piece.data, "base64")]),
        );
      }
      for (const [file, { name, size }] of files.entries()) {
        const from = attaching.get(`${root}/${name}`)?.length;
        if (from === undefined || from < size) return ok({ wants: { file, from: from ?? 0 } });
      }
      for (const { name, hash } of files) {
        const bytes = attaching.get(`${root}/${name}`) ?? new Uint8Array();
        if (createHash("sha256").update(bytes).digest("hex") !== hash)
          return refuse("unavailable", `"${name}" was damaged on its way to the agent.`);
        attached.set(`${root}/${name}`, bytes);
      }
      return ok({});
    },
    async tidy_attachments(conversation, messages) {
      for (const place of [attached, attaching])
        for (const key of place.keys())
          if (messages.some((message) => key.startsWith(`${conversation}/${message}/`)))
            place.delete(key);
      return null;
    },
    set_allowed_images: async () => null,
    tidy_skills: async () => null,
    async connect_shim(id) {
      const shim = shims.get(id);
      if (!shim || find(id).facts.state !== "running")
        throw new Error("The agent connection is unavailable.");
      return shim.connect();
    },
    async *read_spool(id, from) {
      if (find(id).facts.cleaned) return;
      yield* shims.get(id)?.events.slice(from) ?? [];
    },
    async *read_workspace() {},
    async *read_log(id, from) {
      const e = find(id);
      if (e.facts.cleaned) throw new Error("log unavailable after cleanup");
      yield* e.log.slice(from);
    },
  };
  const rest = notBuilt<RunnerRequests>("fake runner");
  const requests = new Proxy({} as RunnerRequests, {
    get(_, name: keyof RunnerRequests) {
      const work = (answers[name] ?? rest[name]) as (...what: unknown[]) => unknown;
      if (name === "read_log" || name === "read_spool")
        return (...what: unknown[]) => {
          if (!up) throw new Error("the runner can't be reached");
          return work(...what);
        };
      return async (...what: unknown[]) => {
        if (!up) throw new Error("the runner can't be reached");
        asked.push(structuredClone({ request: name, what }));
        const at = losses.findIndex((l) => l.request === name);
        const loss = at < 0 ? undefined : losses.splice(at, 1)[0];
        if (loss?.when === "before") throw new Error("the connection broke");
        const answer = await work(...what);
        if (loss) throw new Error("the connection broke");
        return name === "connect_shim" ? answer : structuredClone(answer);
      };
    },
  });
  const extra = {
    executions,
    shims,
    asked,
    attached,
    liveClaims,
    runningOriginals,
    connected(tell: (now: boolean) => void) {
      listeners.add(tell);
      return () => void listeners.delete(tell);
    },
    say(id: ExecutionId, text: string, stream: "out" | "err" = "out") {
      const e = find(id);
      e.log.push({ at: 0, stream, text, position: e.log.length });
    },
    end(id: ExecutionId, how: { success: boolean; output?: string; reason?: string } | "unknown") {
      const e = find(id);
      if (e.facts.state !== "running") throw new Error("it isn't running");
      if (how !== "unknown") e.output = how.output ?? "";
      heldCheckpoints.delete(id);
      shims.get(id)?.loseLine();
      over(
        e,
        how === "unknown"
          ? { known: false }
          : {
              known: true,
              success: how.success,
              endedBeforeSignal: true,
              ...(how.reason && { reason: how.reason }),
            },
      );
    },
    holdCheckpointExit: (id: ExecutionId) => void heldCheckpoints.add(id),
    lose: (request: keyof RunnerRequests, when: "before" | "after") =>
      void losses.push({ request, when }),
    power(on: boolean) {
      up = on;
      if (!on) for (const shim of shims.values()) shim.loseLine();
      for (const tell of listeners) tell(on);
    },
  };
  return new Proxy(extra as never, {
    get: (_, name) =>
      name in extra ? extra[name as keyof typeof extra] : requests[name as keyof RunnerRequests],
  });
}
