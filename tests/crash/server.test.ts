import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { id, type PipelineId, type Point, type RunId } from "@runvo/core";
import { closeOpenLabs, docker, HELPER, labs, until, value } from "./lab";
import { WebLab, waitForRelease } from "./web-lab";

const outputEnv = (id: string) => `    env: { COPIED: "\${{ steps.${id}.output }}" }\n`;
const hold = "trap 'exit 0' TERM\nwhile :; do sleep 0.1; done";

const step = (id: string, script: string, fields = "") =>
  `  - id: ${id}\n    type: script\n    image: ${HELPER}\n    network: []\n${fields}    run: ${JSON.stringify(script)}\n`;

const group = (id: string, ...steps: string[]) =>
  `  - id: ${id}\n    parallel:\n${steps.join("").replace(/^ +/gm, (space) => `${space}    `)}`;

const pendingStart = (lab: WebLab, pipeline: PipelineId) =>
  lab.client.call("start.now", { pipeline, inputs: {} });

const runOf = async (lab: WebLab, pipeline: PipelineId) =>
  until("one run", async () => {
    const runs = (await lab.call("run.list", { pipeline })).items;
    expect(runs.length).toBeLessThanOrEqual(1);
    return runs[0]?.id;
  });

async function begin(lab: WebLab, steps: string, extra = "") {
  const pipeline = await lab.pipeline(steps, extra);
  value(await pendingStart(lab, pipeline));
  return runOf(lab, pipeline);
}

async function killed(lab: WebLab, point: Point) {
  await lab.hit("server", point);
  expect((await lab.outcome("server")).signal).toBe("SIGKILL");
}

async function logs(lab: WebLab, run: RunId, stepName: string, texts: string[]) {
  const execution = (await lab.get(run)).steps.find((step) => step.name === stepName)
    ?.executions[0];
  if (!execution) throw new Error(`No execution for ${stepName}.`);
  const page = await lab.call("run.log", { execution, from: 0 });
  expect(page.lines.map(({ text }) => text)).toEqual(texts);
  expect(new Set(page.lines.map(({ position }) => position)).size).toBe(page.lines.length);
  expect(page.missing).toBeUndefined();
}
afterAll(closeOpenLabs, 45_000);

function row(
  name: string,
  work: (lab: WebLab) => Promise<void>,
  define: (name: string, run: () => Promise<void>, milliseconds: number) => void = test.concurrent,
) {
  define(
    name,
    async () => {
      await labs(async () => {
        const lab = new WebLab();
        try {
          await lab.prepare();
          await lab.server();
          await work(lab);
        } finally {
          await lab.close();
        }
      });
    },
    360_000,
  );
}

row(
  "Docker reuse reinstalls on Restart and serves the replacement to the next run",
  async (lab) => {
    const pipeline = await lab.pipeline(
      step("checkout", "echo pinned > bun.lock") +
        step(
          "install",
          "mkdir node_modules; dd if=/dev/zero of=node_modules/large bs=1000000 count=8 2>/dev/null; cat /proc/sys/kernel/random/uuid > node_modules/token",
          "    reuse: { files: [bun.lock] }\n",
        ) +
        step("read", "cat node_modules/token"),
    );
    const seen = new Set<RunId>();
    const start = async () => {
      value(await pendingStart(lab, pipeline));
      const run = await until(
        "new run",
        async () =>
          (await lab.call("run.list", { pipeline })).items.find(({ id }) => !seen.has(id))?.id,
      );
      seen.add(run);
      return run;
    };

    const token = async (run: RunId) => {
      const read = await lab.step(run, "read", "succeeded");
      const [execution] = read.executions.slice(-1);
      if (!execution) throw new Error("The reader did not run.");
      const { lines } = await lab.call("run.log", { execution, from: 0 });
      const value = lines.at(-1)?.text;
      expect(value).toMatch(/^[0-9a-f-]{36}$/);
      return value;
    };
    const originalRun = await start();
    const original = await token(originalRun);
    // Folders that only the kernel may open hold nothing, so what `du` can't read doesn't matter.
    const stored = () =>
      Number(
        Bun.spawnSync(["du", "-sx", "-B1", lab.env.RUNVO_FILES_FOLDER])
          .stdout.toString()
          .split(/\s/)[0],
      );
    await until("the runs' files are saved", () => stored() > 8_000_000);
    const before = stored();
    const hit = await start();
    expect(await token(hit)).toBe(original);
    expect(stored() - before).toBeLessThanOrEqual(1_000_000);
    expect((await lab.step(hit, "install", "succeeded")).reason).toContain(
      `Reused from ${originalRun}, `,
    );
    expect(lab.startsOf(hit, "install")).toHaveLength(0);
    await lab.press(originalRun, "restart_step", "install");
    await until(
      "the restarted install starts",
      () => lab.startsOf(originalRun, "install").length === 2,
    );
    const replacement = await token(originalRun);
    expect(replacement).not.toBe(original);
    const third = await start();
    expect(await token(third)).toBe(replacement);
    expect(lab.startsOf(third, "install")).toHaveLength(0);
  },
  test.skipIf(!existsSync("/var/run/docker.sock")),
);

row("row 3 · crash after committing the launch job and before sending it", async (lab) => {
  const pipeline = await lab.pipeline(step("script", "echo ran"));
  lab.arm("server", "server.launch_saved");
  const start = pendingStart(lab, pipeline);
  await killed(lab, "server.launch_saved");
  expect(lab.launches).toEqual([]);
  const db = new Database(join(lab.env.RUNVO_APP_DIR, "app.db"), { readonly: true });
  const saved = db.query<{ id: string }, []>("SELECT id FROM executions").all();
  expect(saved).toHaveLength(1);
  db.close();
  await lab.server();
  await start;
  const firstLaunch = await until("the recovered launch request", () => lab.launches[0]);
  expect([firstLaunch.execution]).toEqual(saved.map(({ id }) => id));
  const run = await runOf(lab, pipeline);
  await lab.step(run, "script", "succeeded");
  expect(lab.startsOf(run, "script")).toHaveLength(1);
  expect([...new Set(lab.launches.map(({ execution }) => execution))]).toEqual(
    saved.map(({ id }) => id),
  );
});

row("row 6 · crash while a script runs and reattach to its log", async (lab) => {
  const run = await begin(lab, step("script", `echo before; ${waitForRelease}; echo after`));
  const active = await lab.step(run, "script", "running");
  await lab.kill("server");
  await lab.server();
  await lab.release(active.executions[0]);
  await lab.step(run, "script", "succeeded");
  await logs(lab, run, "script", ["before", "after"]);
  expect(lab.startsOf(run, "script")).toHaveLength(1);
});

row("row 7 · recover an exited script's result from its kept container", async (lab) => {
  const run = await begin(
    lab,
    step("script", `${waitForRelease}; printf result > "$RUNVO_OUTPUT"; echo kept`) +
      step("next", 'printf "%s\\n" "$COPIED"', outputEnv("script")),
  );
  const active = await lab.step(run, "script", "running");
  const [execution] = active.executions;
  await lab.kill("server");
  await lab.release(execution);
  expect(await docker("wait", `runvo-${execution}`)).toBe("0");
  expect(
    await lab.detached("container", ["--filter", `label=runvo.execution=${execution}`]),
  ).toHaveLength(1);
  await lab.server();
  await lab.step(run, "script", "succeeded");
  await logs(lab, run, "script", ["kept"]);
  await lab.step(run, "next", "succeeded");
  await logs(lab, run, "next", ["result"]);
  expect(lab.startsOf(run, "script")).toHaveLength(1);
});

row("row 8 · crash after copying output and before saving the result", async (lab) => {
  lab.arm("server", "server.result_copied");
  const pipeline = await lab.pipeline(
    step("first", 'echo usable > payload; printf copied > "$RUNVO_OUTPUT"') +
      step("next", 'test "$(cat payload)" = usable; printf "%s\\n" "$COPIED"', outputEnv("first")),
  );
  const start = pendingStart(lab, pipeline);
  await killed(lab, "server.result_copied");
  await lab.server();
  await start;
  const run = await runOf(lab, pipeline);
  await lab.step(run, "next", "succeeded");
  await logs(lab, run, "next", ["copied"]);
  expect(lab.startsOf(run, "first")).toHaveLength(1);
  expect(lab.startsOf(run, "next")).toHaveLength(1);
});

row("row 9 · server crash while saving a Stop holds the next step", async (lab) => {
  const run = await begin(lab, step("first", hold) + step("next", "echo unexpected"));
  await lab.step(run, "first", "running");
  lab.arm("server", "server.stop_saved");
  const stop = lab.press(run, "stop_run").catch(() => undefined);
  await killed(lab, "server.stop_saved");
  await lab.server();
  await stop;
  await lab.step(run, "first", "stopped");
  expect((await lab.get(run)).state).toBe("stopped");
  expect(lab.startsOf(run, "next")).toEqual([]);
});

row("row 14 · simulated machine power loss just after publishing complete files", async (lab) => {
  const pipeline = await lab.pipeline(
    step("first", 'echo complete > payload; echo saved > "$RUNVO_ARTIFACTS/report"') +
      step("next", 'test "$(cat payload)" = complete'),
  );
  lab.arm("server", "server.result_saved");
  const start = pendingStart(lab, pipeline);
  await killed(lab, "server.result_saved");
  await lab.kill("runner");
  await docker("restart", lab.proxy);
  await lab.runner();
  await lab.server();
  await start;
  const run = await runOf(lab, pipeline);
  await lab.step(run, "next", "succeeded");
  const [artifact] = await lab.call("run.files", { id: run });
  expect(artifact).toMatchObject({ name: "report", size: 6 });
  expect(lab.startsOf(run, "first")).toHaveLength(1);
  expect(lab.startsOf(run, "next")).toHaveLength(1);
});

row(
  "row 17 · Restart leaves an already running parallel sibling alone",
  async (lab) => {
    const run = await begin(
      lab,
      group(
        "group",
        step("first", "echo first", "    publish: true\n"),
        step("sibling", `${waitForRelease}; echo sibling`),
      ) + step("next", "echo next"),
    );
    const sibling = await lab.step(run, "sibling", "running");
    await lab.step(run, "first", "succeeded");
    lab.arm("server", "server.restart_saved");
    const restarting = lab.press(run, "restart_step", "first").catch(() => undefined);
    await killed(lab, "server.restart_saved");
    await lab.server();
    await restarting;
    await lab.release(sibling.executions[0]);
    const done = await lab.step(run, "sibling", "succeeded");
    expect(done.executions).toEqual(sibling.executions);
    await lab.step(run, "next", "succeeded");
    expect(lab.startsOf(run, "first")).toHaveLength(2);
    expect(lab.startsOf(run, "sibling")).toHaveLength(1);
    expect(lab.startsOf(run, "next")).toHaveLength(1);
  },
  test.concurrent,
);

row("row 18 · reconnect logs with repeated lines and timestamps going backwards", async (lab) => {
  // Change the timestamps in the Docker stream while keeping its framing and marker timestamps
  // intact.
  lab.reply = async (request, forward) => {
    const response = await forward();
    if (!request.path.includes("/logs?") || !request.path.includes("follow=1") || !response.ok)
      return response;
    const data = Buffer.from(await response.arrayBuffer());
    let index = 0;
    for (let offset = 0; offset + 8 <= data.length; ) {
      const begin = offset + 8;
      offset = begin + data.readUInt32BE(offset + 4);
      if (data.subarray(begin, offset).includes(Buffer.from("runvo log of "))) continue;
      if (++index % 2 === 0) data.write("2000", begin, 4, "ascii");
    }
    return new Response(data, { headers: { "content-type": "application/octet-stream" } });
  };
  const pipeline = await lab.pipeline(step("script", "echo same; echo same; echo ending"));
  lab.arm("server", "server.log_written");
  const start = pendingStart(lab, pipeline);
  await killed(lab, "server.log_written");
  await lab.server();
  await start;
  const run = await runOf(lab, pipeline);
  await lab.step(run, "script", "succeeded");
  await logs(lab, run, "script", ["same", "same", "ending"]);
});

row(
  "row 21 · Restart rejects stale pages and an old launch arriving after the epoch",
  async (lab) => {
    const run = await begin(
      lab,
      step("first", `${waitForRelease}; echo first`) + step("next", `${waitForRelease}; echo next`),
    );
    const original = await lab.step(run, "first", "running");
    const oldPage = await lab.get(run);
    await lab.release(original.executions[0]);
    await lab.step(run, "next", "running");
    const oldTap = await lab.client.call("run.press", {
      id: run,
      button: "restart_step",
      step: "first",
      basis: oldPage.basis,
    });
    expect(oldTap.ok).toBe(false);
    const page = await lab.get(run);
    expect(
      page.buttons.find(({ step, name }) => step === "first" && name === "restart_step")?.runsAgain,
    ).toContain("next");
    lab.arm("server", "server.restart_saved");
    const restart = lab.press(run, "restart_step", "first").catch(() => undefined);
    await killed(lab, "server.restart_saved");
    await lab.server();
    await restart;
    const again = await until(
      "restarted first step",
      async () => (await lab.get(run)).steps[0]?.executions[1],
    );
    await lab.release(again);
    const fresh = await until(
      "replacement follower",
      async () => (await lab.get(run)).steps.find((step) => step.name === "next")?.executions[1],
    );
    await lab.release(fresh);
    await lab.step(run, "next", "succeeded");
    expect(lab.startsOf(run, "next")).toHaveLength(2);
  },
);

row("row 34 · Restart an execution that just ended before its result can publish", async (lab) => {
  const run = await begin(lab, step("script", `${waitForRelease}; echo old-ending`));
  const active = await lab.step(run, "script", "running");
  const old = active.executions[0];
  if (!old) throw new Error("No old execution.");
  const held = Promise.withResolvers<void>();
  let first = true;
  lab.runnerReply = async (path, forward) => {
    if (first && path === "/collect") {
      first = false;
      await held.promise;
    }
    return forward();
  };
  try {
    await lab.release(old);
    await until("collection request", () => (first ? undefined : true));
    lab.arm("server", "server.restart_saved");
    const restarting = lab.press(run, "restart_step", "script").catch(() => undefined);
    await killed(lab, "server.restart_saved");
    held.resolve();
    await lab.server();
    await restarting;
    const fresh = await until(
      "replacement script",
      async () => (await lab.get(run)).steps[0]?.executions[1],
    );
    await lab.release(fresh);
    await lab.step(run, "script", "succeeded");
    const oldLog = await lab.call("run.log", { execution: old, from: 0 });
    expect(oldLog.lines.map((line) => line.text)).toEqual(["old-ending"]);
    expect(lab.startsOf(run, "script")).toHaveLength(2);
    await until("old container to be removed", async () =>
      (await lab.detached("container", ["--filter", `label=runvo.execution=${old}`])).length === 0
        ? true
        : undefined,
    );
  } finally {
    held.resolve();
  }
});

row("row 38 · Stop at completion keeps followers held, Resume runs them once", async (lab) => {
  const run = await begin(
    lab,
    step("first", `${waitForRelease}; echo first`) + step("next", "echo next"),
  );
  const active = await lab.step(run, "first", "running");
  const release = Promise.withResolvers<void>();
  let held = false;
  lab.runnerReply = async (path, forward) => {
    if (!held && path === "/collect") {
      held = true;
      await release.promise;
    }
    return forward();
  };
  try {
    await lab.release(active.executions[0]);
    await until("collection after first step exited", () => (held ? true : undefined));
    lab.arm("server", "server.stop_saved");
    const stopping = lab.press(run, "stop_run").catch(() => undefined);
    await killed(lab, "server.stop_saved");
    release.resolve();
    await lab.server();
    await stopping;
    await until("run to stop", async () =>
      (await lab.get(run)).state === "stopped" ? true : undefined,
    );
    await lab.step(run, "first", "succeeded");
    expect(lab.startsOf(run, "next")).toEqual([]);
    await lab.press(run, "resume_run");
    await lab.step(run, "next", "succeeded");
    expect(lab.startsOf(run, "next")).toHaveLength(1);
  } finally {
    release.resolve();
  }
});

row(
  "row 40 · lost start confirmation repeats the same request and creates one run",
  async (lab) => {
    const pipeline = await lab.pipeline(step("script", "echo once"));
    lab.arm("server", "server.start_saved");
    const starting = pendingStart(lab, pipeline);
    await killed(lab, "server.start_saved");
    await lab.server();
    await starting;
    const run = await runOf(lab, pipeline);
    await lab.step(run, "script", "succeeded");
    const writes = lab.writes.filter(({ path }) => path === "/api/start.now");
    expect(writes.length).toBeGreaterThan(1);
    expect(new Set(writes.map(({ request }) => request)).size).toBe(1);
    expect(lab.startsOf(run, "script")).toHaveLength(1);
  },
);

row("row 40 · a lost chat-card approval creates one run", async (lab) => {
  const pipeline = await lab.pipeline(step("script", "echo once"));
  const conversation = await lab.call("chat.open", { kind: "normal" });
  const card = id<"proposal">().parse(Bun.randomUUIDv7());
  const db = new Database(join(lab.env.RUNVO_APP_DIR, "app.db"));
  try {
    // Start at the approval boundary. The shim and chat tests cover how the proposal is staged.
    const basis = createHash("sha256")
      .update(JSON.stringify([1, null, null, null]))
      .digest("hex");
    db.run("INSERT INTO chat_cards (id, body) VALUES (?, ?)", [
      card,
      JSON.stringify({
        id: card,
        conversation: conversation.id,
        message: "review",
        delivery: "review",
        at: Date.now(),
        state: "open",
        operation: "start.now",
        input: { pipeline, version: 1, inputs: {} },
        shown: "Start C1, version 1.\nInputs:\n{}",
        basis,
      }),
    ]);
  } finally {
    db.close();
  }
  const press = { id: card, approve: true, basis: card };
  lab.arm("server", "server.start_saved");
  const approving = lab.client.call("chat.decide_proposal", press).catch(() => undefined);
  await killed(lab, "server.start_saved");
  await lab.server();
  await approving;
  await lab.call("chat.decide_proposal", press);
  const run = await runOf(lab, pipeline);
  await lab.step(run, "script", "succeeded");
  await until("the chat card to recover", async () =>
    (await lab.call("chat.get", { id: conversation.id })).cards?.find(
      (entry) => entry.id === card && entry.state === "done",
    ),
  );
  expect(lab.startsOf(run, "script")).toHaveLength(1);
});

row("row 42 · a script that never ends fails on its timeout", async (lab) => {
  const run = await begin(lab, step("script", hold, "    timeout: 5s\n"));
  expect(await lab.step(run, "script", "failed")).toMatchObject({
    reason: expect.stringMatching(/time/i),
  });
  expect(lab.startsOf(run, "script")).toHaveLength(1);
});

row("row 43 · crash while an exited script's log is being read", async (lab) => {
  const blocked = Promise.withResolvers<void>();
  let reading = false;
  let holdLog = true;
  let exited = false;
  lab.runnerReply = async (path, forward) => {
    if (path === "/read_log" && holdLog && exited) {
      reading = true;
      await blocked.promise;
    }
    const response = await forward();
    if (path === "/inspect" && response.ok && (await response.clone().json())?.state === "over")
      exited = true;
    return response;
  };
  try {
    const run = await begin(lab, step("script", "echo final"));
    await until("log read request", () => (reading ? true : undefined));
    await lab.step(run, "script", "collecting");
    await lab.kill("server");
    holdLog = false;
    blocked.resolve();
    await lab.server();
    await lab.step(run, "script", "succeeded");
    await logs(lab, run, "script", ["final"]);
    expect(lab.startsOf(run, "script")).toHaveLength(1);
  } finally {
    blocked.resolve();
  }
});

for (const point of ["server.publish_noted", "server.published"] as const)
  row(`row 45 · crash at ${point} leaves exactly one published generation`, async (lab) => {
    const pipeline = await lab.pipeline(
      step("first", "echo durable > payload") + step("next", 'test "$(cat payload)" = durable'),
    );
    lab.arm("server", point);
    const starting = pendingStart(lab, pipeline);
    await killed(lab, point);
    await lab.server();
    await starting;
    const run = await runOf(lab, pipeline);
    await lab.step(run, "next", "succeeded");
    expect(lab.startsOf(run, "first")).toHaveLength(1);
    expect(lab.startsOf(run, "next")).toHaveLength(1);
  });

row("row 52 · Restart during publication does not launch from the old result", async (lab) => {
  const release = Promise.withResolvers<void>();
  let first = true;
  lab.runnerReply = async (path, forward) => {
    if (first && path === "/publish") {
      first = false;
      await release.promise;
    }
    return forward();
  };
  try {
    const run = await begin(
      lab,
      step("first", "echo result > payload") + step("next", "cat payload"),
    );
    await until("publish request", () => (first ? undefined : true));
    lab.arm("server", "server.restart_saved");
    const restarting = lab.press(run, "restart_step", "first").catch(() => undefined);
    await killed(lab, "server.restart_saved");
    expect(lab.startsOf(run, "next")).toEqual([]);
    release.resolve();
    await lab.server();
    await restarting;
    await lab.step(run, "next", "succeeded");
    expect(lab.startsOf(run, "first")).toHaveLength(2);
    expect(lab.startsOf(run, "next")).toHaveLength(1);
  } finally {
    release.resolve();
  }
});

row(
  "row 81 · Stop cancels a Restart waiting for publication and Resume uses the result",
  async (lab) => {
    const release = Promise.withResolvers<void>();
    let first = true;
    lab.runnerReply = async (path, forward) => {
      if (path === "/publish") {
        first = false;
        await release.promise;
      }
      return forward();
    };
    try {
      const run = await begin(
        lab,
        step("first", "echo retained > payload") + step("next", 'test "$(cat payload)" = retained'),
      );
      await until("publish request", () => (first ? undefined : true));
      lab.arm("server", "server.restart_saved");
      const restarting = lab.press(run, "restart_step", "first").catch(() => undefined);
      await killed(lab, "server.restart_saved");
      await lab.server();
      await lab.press(run, "stop_run");
      release.resolve();
      await restarting;
      await until("held run", async () =>
        (await lab.get(run)).state === "stopped" ? true : undefined,
      );
      expect(lab.startsOf(run, "next")).toEqual([]);
      await lab.press(run, "resume_run");
      await lab.step(run, "next", "succeeded");
      expect(lab.startsOf(run, "first")).toHaveLength(1);
      expect(lab.startsOf(run, "next")).toHaveLength(1);
    } finally {
      release.resolve();
    }
  },
);

row(
  "row 86 · simulated machine power loss leaves the running follower unclear until Resume",
  async (lab) => {
    const run = await begin(
      lab,
      step("first", "echo prior > payload") +
        step("next", `test "$(cat payload)" = prior; ${waitForRelease}`),
    );
    await lab.step(run, "first", "succeeded");
    const follower = await lab.step(run, "next", "running");
    const [execution] = follower.executions;
    if (!execution) throw new Error("No follower execution.");
    await lab.kill("server");
    await lab.kill("runner");
    await docker("kill", `runvo-${execution}`);
    await docker("restart", lab.proxy);
    await lab.runner();
    await lab.server();
    await lab.step(run, "next", "lost");
    expect(lab.startsOf(run, "next")).toHaveLength(1);
    await lab.press(run, "resume_step", "next");
    const fresh = await until(
      "resumed follower",
      async () => (await lab.get(run)).steps.find((step) => step.name === "next")?.executions[1],
    );
    await lab.release(fresh);
    await lab.step(run, "next", "succeeded");
    expect(lab.startsOf(run, "first")).toHaveLength(1);
    expect(lab.startsOf(run, "next")).toHaveLength(2);
  },
);

row(
  "row 17 · Restart while a downstream execution is active discards its old result",
  async (lab) => {
    const run = await begin(
      lab,
      step("first", "echo fresh > payload") +
        step("next", `${waitForRelease}; test "$(cat payload)" = fresh`),
    );
    const old = await lab.step(run, "next", "running");
    lab.arm("server", "server.restart_saved");
    const restart = lab.press(run, "restart_step", "first").catch(() => undefined);
    await killed(lab, "server.restart_saved");
    await lab.server();
    await restart;
    const fresh = await until(
      "replacement follower",
      async () => (await lab.get(run)).steps.find((step) => step.name === "next")?.executions[1],
    );
    await lab.release(fresh);
    const current = await lab.step(run, "next", "succeeded");
    expect(current.attempt).not.toEqual(old.attempt);
    expect(lab.startsOf(run, "first")).toHaveLength(2);
    expect(lab.startsOf(run, "next")).toHaveLength(2);
  },
);

row(
  "row 38 · Resume a tolerated failure after a follower ran, with the follower listed on the button",
  async (lab) => {
    const failOnce = "if [ ! -f tried ]; then touch tried; exit 13; fi";
    const run = await begin(
      lab,
      step("first", failOnce, "    continue_on_error: true\n") + step("next", "echo follower"),
    );
    await lab.step(run, "next", "succeeded");
    const page = await lab.get(run);
    const button = page.buttons.find(
      ({ step, name }) => step === "first" && name === "resume_step",
    );
    expect(button).toMatchObject({ runsAgain: expect.arrayContaining(["next"]) });
    lab.arm("server", "server.restart_saved");
    const resume = lab.press(run, "resume_step", "first").catch(() => undefined);
    await killed(lab, "server.restart_saved");
    await lab.server();
    await resume;
    await lab.step(run, "first", "succeeded");
    await lab.step(run, "next", "succeeded");
    expect(lab.startsOf(run, "next")).toHaveLength(2);
  },
);

row("row 45 · permanent artifact read failure takes publication back for Resume", async (lab) => {
  let fail = true;
  lab.runnerReply = (path, forward) =>
    fail && path === "/read_artifact"
      ? Promise.resolve(new Response("Simulated read error", { status: 500 }))
      : forward();
  const run = await begin(
    lab,
    step("first", 'echo retained > payload; echo result > "$RUNVO_ARTIFACTS/report"') +
      step("next", 'test "$(cat payload)" = retained'),
  );
  const failed = await lab.step(run, "first", "failed");
  const [execution] = failed.executions;
  expect(execution).toBeDefined();
  const copy = join(
    lab.env.RUNVO_FILES_FOLDER,
    "attempts",
    String(execution),
    "copy",
    "workspace",
    "payload",
  );
  expect(existsSync(copy)).toBe(true);
  expect(readFileSync(copy, "utf8")).toBe("retained\n");
  expect(lab.runnerCalls).not.toContain("/publish");
  expect(lab.startsOf(run, "next")).toEqual([]);
  fail = false;
  await lab.press(run, "resume_step", "first");
  await lab.step(run, "next", "succeeded");
  expect(lab.startsOf(run, "next")).toHaveLength(1);
});

row(
  "row 86 · simulated machine power loss allows a replay-safe follower to retry itself",
  async (lab) => {
    const run = await begin(
      lab,
      step("first", "echo prior > payload") +
        step("next", `test "$(cat payload)" = prior; ${waitForRelease}`, "    replay_safe: true\n"),
    );
    const follower = await lab.step(run, "next", "running");
    const [execution] = follower.executions;
    if (!execution) throw new Error("No follower execution.");
    await lab.kill("server");
    await lab.kill("runner");
    await docker("kill", `runvo-${execution}`);
    await docker("restart", lab.proxy);
    await lab.runner();
    await lab.server();
    const fresh = await until(
      "replayed follower",
      async () => (await lab.get(run)).steps.find((step) => step.name === "next")?.executions[1],
    );
    await lab.release(fresh);
    await lab.step(run, "next", "succeeded");
    expect(lab.startsOf(run, "first")).toHaveLength(1);
    expect(lab.startsOf(run, "next")).toHaveLength(2);
  },
);

row("row 45 · a failed result write after rename puts the generation back", async (lab) => {
  let moved = false;
  let failed = false;
  lab.runnerReply = async (path, forward) => {
    if (moved && !failed && path === "/collect") {
      failed = true;
      return Response.json({
        ok: false,
        problems: [{ code: "unavailable", text: "Cannot save the result file." }],
      });
    }
    const response = await forward();
    if (path === "/publish" && response.ok && (await response.clone().json()).ok) moved = true;
    return response;
  };
  const run = await begin(
    lab,
    step("first", "echo retained > payload") + step("next", 'test "$(cat payload)" = retained'),
  );
  const attempt = await lab.step(run, "first", "failed");
  expect(lab.runnerCalls).toContain("/take_back");
  expect(lab.startsOf(run, "next")).toEqual([]);
  const payload = join(
    lab.env.RUNVO_FILES_FOLDER,
    "attempts",
    String(attempt.executions[0]),
    "copy",
    "workspace",
    "payload",
  );
  expect(readFileSync(payload, "utf8")).toBe("retained\n");
  await lab.press(run, "resume_step", "first");
  await lab.step(run, "next", "succeeded");
  expect(lab.startsOf(run, "next")).toHaveLength(1);
});

test("row 44 · tolerated parallel failure publishes a sibling copy, including a failed publisher", async () => {
  await labs(async () => {
    const lab = new WebLab();
    lab.env.RUNVO_LABELS = JSON.stringify({ "runvo-test": "T44" });
    lab.labels.splice(0, 2, "--label", "runvo-test=T44");
    lab.filters.splice(0, 2, "--filter", "label=runvo-test=T44");
    try {
      await lab.prepare();
      await lab.server();
      for (const publish of [false, true]) {
        const steps =
          step("prep", "echo input > shared") +
          group(
            "pair",
            step(
              "a",
              `test "$(cat shared)" = input; if [ -f mine ]; then test "$(cat mine)" = owned; echo resumed; exit 0; fi; echo owned > mine; ${waitForRelease}; printf hidden > "$RUNVO_OUTPUT"; exit 17`,
              `    continue_on_error: true\n${publish ? "    publish: true\n" : ""}`,
            ),
            step("b", waitForRelease),
          ) +
          step(
            "after",
            `test "$(cat shared)" = input; test "$(cat /siblings/a/mine)" = owned; if [ "$RUNVO_FAILED_SIBLINGS" = a ]; then test ! -e mine; test -z "$COPIED"; else test ${publish ? "-e" : "! -e"} mine; fi`,
            outputEnv("a"),
          );
        const run = await begin(lab, steps);
        await lab.step(run, "prep", "succeeded");
        const a = await lab.step(run, "a", "running");
        lab.arm("server", "server.publish_noted");
        await lab.release(a.executions[0]);
        await killed(lab, "server.publish_noted");
        await lab.server();
        await lab.step(run, "a", "failed");
        const generations = join(lab.env.RUNVO_FILES_FOLDER, "generations");
        const saved = readdirSync(generations).some((file) =>
          existsSync(join(generations, file, "upper", "mine")),
        );
        expect(saved).toBe(true);
        const b = await lab.step(run, "b", "running");
        expect(lab.startsOf(run, "after")).toHaveLength(0);
        await lab.release(b.executions[0]);
        await lab.step(run, "after", "succeeded");
        expect(lab.startsOf(run, "a")).toHaveLength(1);
        expect(lab.startsOf(run, "after")).toHaveLength(1);
        await lab.press(run, "resume_step", "a");
        await lab.step(run, "a", "succeeded");
        await lab.step(run, "after", "succeeded");
        expect(lab.startsOf(run, "a")).toHaveLength(2);
        expect(lab.startsOf(run, "b")).toHaveLength(1);
        expect(lab.startsOf(run, "after")).toHaveLength(2);
      }
    } finally {
      await lab.close();
    }
  });
}, 360_000);
