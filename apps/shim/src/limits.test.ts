import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { ShimAnswer } from "@runvo/protocol";
import { cleanUp, done, lab, line, no, token, until } from "./lab-line";

cleanUp();

test("the same question is one, with its choices; it is in the spool before the agent goes on", async () => {
  const at = lab();
  at.start();
  const server = await line(at.folder);
  const question = '{"question":"Which colour?","choices":["red","blue"]}';
  await server.ask({
    do: "message",
    text: `ask ${question}\nrun grep -c Which ../shim/spool.ndjson\nask ${question}\nask {"question":"Which animal?"}\nask {"question":""}`,
  });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  expect(
    at.events().flatMap((one) => (one.is === "asks" ? [[one.kind, one.text, one.choices]] : [])),
  ).toEqual([
    ["question", "Which colour?", ["red", "blue"]],
    ["question", "Which animal?", undefined],
  ]);
  const results = at
    .events()
    .flatMap((one) =>
      one.is === "activity" && one.activity.kind === "question" && one.activity.status !== "running"
        ? [JSON.stringify(one.activity.result)]
        : [],
    );
  expect(results.map((text) => text.includes("The answer will come as the next message."))).toEqual(
    [true, true, true, false],
  );
  expect(at.last("turn_ended")?.calls.total).toBe(1);
  // In another turn it is a new question.
  await server.ask({ do: "message", text: `ask ${question}` });
  await until("the second turn ends", () => at.count("turn_ended") === 2);
  expect(at.count("asks")).toBe(3);
  expect(
    at
      .events()
      .some(
        (one) =>
          one.is === "activity" &&
          one.activity.kind === "question" &&
          one.activity.title === "Which animal?",
      ),
  ).toBe(true);
});

test("at most 20 questions are open and 200 are asked in all; outside of a turn there are none", async () => {
  const at = lab();
  at.start();
  const server = await line(at.folder);
  await until("it is ready", () => at.count("ready") === 1);
  const agent = (value: string) =>
    new Promise<string>((resolve) => {
      let text = "";
      const socket = connect(`\0runvo-lab-${at.folder}`, () => socket.write(value));
      socket.on("data", (data) => {
        text += data;
      });
      socket.on("close", () => resolve(text));
      socket.on("error", () => {});
    });
  expect(await agent('{"question":"Now?"}\n')).toContain('"sent":false');
  for (let turn = 1; turn <= 11; turn++) {
    await server.ask({ do: "message", text: `until go-${turn}` });
    for (let i = 0; i < 25; i++) await agent(`{"question":"${turn} ${i}"}\n`);
    expect(at.count("asks")).toBe(Math.min(turn * 20, 200));
    writeFileSync(at.file(`go-${turn}`), "");
    await until("the turn ends", () => at.count("turn_ended") === turn);
  }
  // It can do nothing else there.
  await server.ask({ do: "message", text: "until never" });
  const before = at.events().length;
  for (const odd of [
    `{"token":"${token}","after":0}\n`,
    '{"id":"x","do":"finish","turn":12}\n',
    "nothing\n",
    `{"question":"${"x".repeat(9000)}"}\n`,
  ])
    expect(await agent(odd)).not.toContain('"sent":true');
  expect(await agent("x".repeat(200_000))).toBe("");
  expect(
    at
      .events()
      .slice(before)
      .filter((one) => one.is !== "activity" && one.is !== "turn_ended"),
  ).toEqual([]);
});

test("work limit: running calls end, the agent is paused, also without a server, and goes on after Go on", async () => {
  const at = lab({ callLimit: 3 });
  at.start();
  const server = await line(at.folder);
  await server.ask({
    do: "message",
    text: "start sleep 0.5; echo a >> did\nstart sleep 0.3; echo b >> did\nstart sleep 0.4; echo c >> did\nwait\nsleep 5000\nrun echo d >> did\nsay All",
  });
  server.close();
  await until("it is paused", () => at.count("turn_ended") === 1);
  expect(at.last("turn_ended")).toMatchObject({
    how: "work_limit",
    calls: { total: 3, open: [], failed: [] },
  });
  expect(readFileSync(at.file("did"), "utf8").split("\n").sort().join("")).toBe("abc");
  const back = await line(at.folder, at.events().length);
  expect(
    await back.ask({
      do: "message",
      text: "run echo e >> did\nrun echo f >> did\nsay On",
      moreCalls: 3,
    }),
  ).toEqual(done);
  await until("the next turn ends", () => at.count("turn_ended") === 2);
  expect(at.last("turn_ended")).toMatchObject({ how: "normal", text: "On" });
});

test("work limit: an agent that starts more and more is cut off, and its commands are ended", async () => {
  const at = lab({ callLimit: 2 });
  at.start();
  const server = await line(at.folder);
  await server.ask({
    do: "message",
    text: `${Array.from({ length: 40 }, (_, i) => `start sleep 3; touch did-${i}\nsleep 50`).join("\n")}\nwait\nsay All`,
  });
  await until("it is cut off", () => at.count("turn_ended") === 1);
  const end = at.last("turn_ended");
  expect(end?.how).toBe("work_limit");
  expect(end?.calls.total).toBeLessThan(40);
  expect(end?.calls.open.length).toBeGreaterThan(0);
  await Bun.sleep(3200);
  expect(readdirSync(join(at.folder, "workspace"))).toEqual([]);
});

test("work limit: one more call and a while later it is cut off too", async () => {
  const at = lab({ callLimit: 1 });
  at.start();
  const server = await line(at.folder);
  const from = Date.now();
  await server.ask({ do: "message", text: "start sleep 30\nstart sleep 31\nwait" });
  await until("it is cut off", () => at.count("turn_ended") === 1);
  expect(Date.now() - from).toBeGreaterThan(600);
  expect(at.last("turn_ended")).toMatchObject({
    how: "work_limit",
    calls: { open: ["sleep 30", "sleep 31"] },
  });
});

test("a CLI that doesn't pause is ended, and the program with it", async () => {
  const at = lab({ callLimit: 1 });
  const shim = at.start();
  await (await line(at.folder)).ask({ do: "message", text: "deaf\nrun touch did\nsleep 20000" });
  expect(await shim.exited).toBe(1);
  expect(at.last("turn_ended")).toMatchObject({
    how: "work_limit",
    cutOff: true,
    calls: { total: 1, open: [] },
  });
  expect(at.agents()).toEqual([]);
});

test("once a limit has fired, that is how the turn ended, also when it had just finished", async () => {
  const at = lab({ callLimit: 1 });
  at.start();
  await (await line(at.folder)).ask({ do: "message", text: "quick\nrun touch did\nsleep 20000" });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  expect(at.last("turn_ended")).toMatchObject({ how: "work_limit", calls: { total: 1, open: [] } });
  const late = lab({ seconds: 1 });
  const shim = late.start();
  await (await line(late.folder)).ask({ do: "message", text: "quick\nsleep 20000" });
  expect(await shim.exited).toBe(124);
  expect(late.last("turn_ended")).toMatchObject({ how: "timeout" });
});

test("a spool that is full ends the program: `log_limit` is its last event, and it never goes on", async () => {
  const at = lab();
  const limit = 20_000;
  const shim = at.start({ LAB_SPOOL: `${limit}` });
  const server = await line(at.folder);
  await server.ask({
    do: "message",
    text: `${"run head -c 300 /dev/zero | tr '\\0' x\n".repeat(40)}say Done`,
  });
  expect(await shim.exited).toBe(1);
  expect(at.count("log_limit")).toBe(1);
  expect(at.events().at(-1)?.is).toBe("log_limit");
  expect(at.count("turn_ended")).toBe(0);
  expect(statSync(at.spool).size).toBeLessThanOrEqual(limit);
  expect(at.agents()).toEqual([]);
  await until("the server heard it", () => server.heard.at(-1)?.is === "log_limit");
  expect(await at.start().exited).toBe(1);
});

test("a message that no longer fits into the spool isn't given to the agent", async () => {
  const at = lab();
  const shim = at.start({ LAB_SPOOL: "1300" });
  const server = await line(at.folder);
  await until("it is ready", () => at.count("ready") === 1);
  server.send({ do: "message", text: "say Hello" }, "x".repeat(2000));
  expect(await shim.exited).toBe(1);
  expect(at.kinds()).toEqual(["log_limit"]);
  expect(at.given("Hello")).toBe(0);
  expect(await at.start().exited).toBe(1);
  expect(at.kinds()).toEqual(["log_limit"]);
});

test("the time of a step ends it, also without a server; time with only an open permission doesn't count", async () => {
  const at = lab({ seconds: 2, permissions: "ask" });
  const shim = at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "run touch allowed\nstart sleep 30\nwait" });
  await until("it asks", () => at.count("asks") === 1);
  await Bun.sleep(3000);
  expect(at.count("turn_ended")).toBe(0);
  const first = at.last("asks");
  if (first) expect(await server.ask({ do: "decide", ask: first.ask, allow: true })).toEqual(done);
  await until("it asks again", () => at.count("asks") === 2);
  const second = at.last("asks");
  if (second) await server.ask({ do: "decide", ask: second.ask, allow: true });
  server.close();
  expect(await shim.exited).toBe(124);
  expect(at.last("turn_ended")).toMatchObject({ how: "timeout", calls: { open: ["sleep 30"] } });
  expect(at.agents()).toEqual([]);
});

test("an answer to a permission counts once and only for that request", async () => {
  const at = lab({ permissions: "ask" });
  at.start();
  const server = await line(at.folder);
  await server.ask({ do: "message", text: "run echo 1 >> did\nrun echo 2 >> did\nsay Done" });
  await until("it asks", () => at.count("asks") === 1);
  const first = at.last("asks");
  if (!first) throw new Error("no question");
  expect(await server.ask({ do: "decide", ask: first.ask, allow: true }, "yes")).toEqual(done);
  await until("it asks again", () => at.count("asks") === 2);
  expect(await server.ask({ do: "decide", ask: first.ask, allow: true }, "yes")).toEqual(done);
  expect(await server.ask({ do: "decide", ask: first.ask, allow: true }, "another yes")).toEqual(
    no("too_late"),
  );
  await Bun.sleep(100);
  expect(readFileSync(at.file("did"), "utf8")).toBe("1\n");
  const second = at.last("asks");
  if (second)
    expect(await server.ask({ do: "decide", ask: second.ask, allow: false })).toEqual(done);
  await until("the turn ends", () => at.count("turn_ended") === 1);
  expect(readFileSync(at.file("did"), "utf8")).toBe("1\n");
  expect(at.count("settled")).toBe(2);
});

test("messages sent just before, at and after the end of a turn are answered exactly once or refused", async () => {
  const at = lab();
  at.start();
  const server = await line(at.folder);
  let given = 0;
  for (let i = 0; i < 8; i++) {
    await server.ask({ do: "message", text: `sleep 100\nsay A${i}` });
    await Bun.sleep(i * 15);
    for (let answer: ShimAnswer | undefined; !answer?.done; )
      answer = await server.ask({ do: "message", text: `say B${i}` });
    given += 2;
    await until("both turns end", () => at.count("turn_ended") === given);
  }
  expect(at.events().flatMap((one) => (one.is === "turn_ended" ? [one.text] : []))).toEqual(
    Array.from({ length: 8 }, (_, i) => [`A${i}`, `B${i}`]).flat(),
  );
  expect(at.kinds()).toEqual(
    Array.from({ length: 16 }, () => ["turn_began", "turn_ended"] as const).flat(),
  );
  expect(at.given("say B")).toBe(8);
});

test("a CLI that never gets ready is ended, with an error that says so", async () => {
  const at = lab();
  const shim = at.start({ LAB_SILENT: "1" });
  expect(await shim.exited).toBe(1);
  expect(at.events()).toMatchObject([
    {
      is: "activity",
      activity: { kind: "error", status: "failed", title: "The agent didn't get ready in time." },
    },
  ]);
  expect(at.agents()).toEqual([]);
});

test("each turn's end says what was used so far, also after a restart of the program", async () => {
  const at = lab();
  const first = at.start();
  await (await line(at.folder)).ask({ do: "message", text: "run sleep 0.3\nsay One" });
  await until("the turn ends", () => at.count("turn_ended") === 1);
  const used = at.last("turn_ended")?.used;
  expect(used?.calls).toBe(1);
  expect(used?.milliseconds).toBeGreaterThan(250);
  first.kill("SIGKILL");
  await first.exited;
  at.start();
  await until("it is ready again", () => at.count("ready") === 2);
  await (await line(at.folder, at.events().length)).ask({
    do: "message",
    text: "run true\nsay Two",
  });
  await until("the second turn ends", () => at.count("turn_ended") === 2);
  expect(at.last("turn_ended")?.used.calls).toBe(2);
  expect(at.last("turn_ended")?.used.milliseconds).toBeGreaterThan(used?.milliseconds ?? 0);
});
