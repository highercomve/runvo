// Kills the runner at random, while Docker's replies are lost and its requests come late.
// `KILLS=200` for the full test.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "@runvo/core";
import { fakeBackend, fakeDisk, fakeNetworks, fakeStepFiles } from "@runvo/fakes";
import { type ExecutionFacts, LABEL, launchSpec } from "@runvo/protocol";
import {
  createJournal,
  makeContainers,
  makeGate,
  makeImages,
  makeJournal,
  makeRunner,
  type RunnerSettings,
} from "@runvo/runner";
import { serve } from "./socket";

const DOCKER = "/var/run/docker.sock";
const HELPER = "runvo-helper-test";
const LABS = 4;

const MOMENTS = [
  "before create",
  "after create",
  "before start",
  "after start",
  "after start",
  "before kill",
  "after kill",
  "any",
];

const KILLS = Number(process.env.KILLS ?? 40);

/** The runner that is killed: the real one, with networks and files that need nobody else. */
async function runnerProgram(folder: string, installation: string): Promise<void> {
  const settings: RunnerSettings = {
    installation,
    dockerSocket: join(folder, "docker.sock"),
    database: join(folder, "runner.db"),
    filesFolder: folder,
    filesVolume: "",
    proxySocket: "",
    proxyContainer: `runvo-r5-proxy-${installation}`,
    labels: { "runvo-test": "R5" },
    graceSeconds: 1,
  };
  const journal = makeJournal(settings, 1);
  const gate = makeGate({ journal });
  await gate.atBoot();
  const files = {
    ...fakeStepFiles(),
    prepare: async () =>
      ok({
        mounts: [{ volume: `runvo-r5-${installation}`, subpath: "", at: "/out", readOnly: false }],
      }),
  };
  const disk = fakeDisk(() => 1);
  const runner = makeRunner(
    {
      journal,
      gate,
      containers: makeContainers(settings),
      images: makeImages(settings),
      networks: fakeNetworks(),
      files,
      disk,
    },
    1,
    3,
  );
  await serve(join(folder, "runner.sock"), { ...runner, versions: fakeBackend().versions }, [
    process.getuid?.() ?? -1,
  ]);
}

const [program, folderOfProgram, installationOfProgram] = (process.env.RUNVO_KILLED ?? "").split(
  "|",
);

if (program && folderOfProgram && installationOfProgram)
  await runnerProgram(folderOfProgram, installationOfProgram);
else {
  // An image that was never in a registry may have no digest. The runner needs one; the relay below
  // gives Docker the name instead.
  const image = `${HELPER}@${(await run("docker", "image", "inspect", "-f", "{{.Id}}", HELPER)).trim()}`;
  const cleanUps: (() => Promise<unknown>)[] = [];
  afterAll(async () => {
    for (const cleanUp of cleanUps) await cleanUp();
  }, 60_000);
  for (let number = 1; number <= LABS; number++)
    test.concurrent(
      `never two starts, nothing left behind (${number})`,
      () => lab(image, Math.ceil(KILLS / LABS), cleanUps),
      300_000,
    );
}

async function run(...command: string[]): Promise<string> {
  const job = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [out, problem, code] = await Promise.all([
    new Response(job.stdout).text(),
    new Response(job.stderr).text(),
    job.exited,
  ]);
  if (code) throw new Error(problem);
  return out;
}

async function lab(
  image: string,
  kills: number,
  cleanUps: (() => Promise<unknown>)[],
): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "runvo-kill-"));
  const installation = Bun.randomUUIDv7();
  const volume = `runvo-r5-${installation}`;
  const own = `label=${LABEL.installation}=${installation}`;
  const left = async () =>
    (
      await run(
        "docker",
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        own,
        "--filter",
        `label=${LABEL.role}=execution`,
      )
    )
      .split("\n")
      .filter(Boolean);

  const inVolume = (script: string) =>
    run(
      "docker",
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "0:0",
      "--label",
      "runvo-test=R5",
      "-v",
      `${volume}:/out`,
      HELPER,
      "sh",
      "-c",
      script,
    );
  let runner: Bun.Subprocess | undefined;
  let docker: Bun.Server<undefined> | undefined;
  cleanUps.push(async () => {
    runner?.kill("SIGKILL");
    await docker?.stop(true);
    const ids = [...(await left()), `runvo-r5-proxy-${installation}`];
    await run("docker", "rm", "-f", ...ids);
    await run("docker", "volume", "rm", "-f", volume);
    rmSync(folder, { recursive: true, force: true });
  });
  await run("docker", "volume", "create", "--label", "runvo-test=R5", volume);
  await inVolume("chmod 777 /out");
  // Its start time tells the runner that Docker ran on.
  await run(
    "docker",
    "run",
    "-d",
    "--init",
    "--network",
    "none",
    "--name",
    `runvo-r5-proxy-${installation}`,
    "--label",
    "runvo-test=R5",
    "--label",
    own.slice(6),
    "--label",
    `${LABEL.role}=service`,
    HELPER,
    "sleep",
    "900",
  );
  createJournal(join(folder, "runner.db"), installation, 1);

  // Docker as the runner sees it: 12% of the requests come late, 12% of the replies never.
  let chaos = true;
  const starts = new Map<string, number>();
  const trouble = { lost: 0, late: 0 };
  /** Called when a request is about to reach Docker, and when Docker has done it. */
  let atRequest = (_: string) => {};
  docker = Bun.serve({
    unix: join(folder, "docker.sock"),
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body =
        request.method === "POST"
          ? (await request.text()).replace(`"Image":"${image}"`, `"Image":"${HELPER}"`)
          : undefined;
      const started = /containers\/(\w+)\/start$/.exec(url.pathname)?.[1];
      if (started) starts.set(started, (starts.get(started) ?? 0) + 1);
      const matters = /(create|start|kill)$/.test(url.pathname) || request.method === "DELETE";
      if (chaos && matters && Math.random() < 0.12) {
        trouble.late++;
        await Bun.sleep(Math.random() * 1800);
      }
      const kind = url.pathname.split("/").at(-1);
      atRequest(`before ${kind}`);
      const answer = await fetch(
        `http://docker${url.pathname.replace(image, HELPER)}${url.search}`,
        {
          unix: DOCKER,
          method: request.method,
          keepalive: false,
          ...(body && { body }),
          headers: { "content-type": "application/json" },
        },
      );
      const text = await answer.text();
      atRequest(`after ${kind}`);
      if (chaos && matters && Math.random() < 0.12) {
        trouble.lost++;
        await Bun.sleep(12_000);
      }
      return new Response([204, 304].includes(answer.status) ? null : text, {
        status: answer.status,
      });
    },
  });
  const boot = () => {
    rmSync(join(folder, "runner.sock"), { force: true });
    runner = Bun.spawn(["bun", import.meta.path], {
      env: { ...process.env, RUNVO_KILLED: `runner|${folder}|${installation}` },
      stdout: "inherit",
      stderr: "inherit",
    });
  };

  async function ask(request: string, ...what: unknown[]) {
    for (;;) {
      try {
        const answer = await fetch(`http://runner/${request}`, {
          unix: join(folder, "runner.sock"),
          method: "POST",
          body: JSON.stringify(what),
          keepalive: false,
          signal: AbortSignal.timeout(15_000),
        });
        if (answer.ok) return await answer.json();
      } catch {}
      await Bun.sleep(30);
    }
  }

  // The server: launches work, stops or replaces some of it, and launches again only what never
  // started.
  const done: { owner: string; execution: string; facts: ExecutionFacts; quietAt: number }[] = [];
  let going = true;
  async function work(): Promise<void> {
    while (going) {
      const owner = Bun.randomUUIDv7();
      const what = Math.random();
      const interrupt = what < 0.25 ? "stop" : what < 0.4 ? "raise" : undefined;
      const at = Date.now() + Math.random() * 1500;
      let interrupted = false;
      for (let generation = 1; ; generation++) {
        const execution = Bun.randomUUIDv7();
        const script = `echo ${owner} ${execution} $(date +%s%N) >> /out/starts; sleep ${(Math.random() * 1.2).toFixed(2)}`;
        const limits = { seconds: 60, cpu: 0.5, memoryMb: 32, diskMb: 10, logMb: 1 };
        const spec = launchSpec.parse({
          owner,
          epoch: 1,
          execution,
          startKey: owner,
          generation,
          kind: "script",
          image,
          script,
          env: {},
          secrets: [],
          tools: [],
          files: { from: "empty", siblings: {} },
          hosts: [],
          limits,
        });
        const answer = await ask("launch", spec);
        if (!answer.admitted) break;
        let facts: ExecutionFacts;
        for (;;) {
          facts = await ask("inspect", execution);
          if (facts.state === "over" || facts.state === "never_started") break;
          if (interrupt && !interrupted && Date.now() > at) {
            interrupted = true;
            if (interrupt === "stop") await ask("stop", execution, "stopped");
            else await ask("raise_epoch", { owner, epoch: 2 });
          }
          await Bun.sleep(60);
        }
        done.push({ owner, execution, facts, quietAt: Date.now() });
        await ask("cleanup", execution, "saved", "nothing");
        if (facts.state === "over" || interrupted) break;
      }
    }
  }
  boot();
  await ask("set_allowed_images", [image], 1);
  const workers = [work(), work(), work()];
  for (let kill = 0; kill < kills; kill++) {
    // Once it answers: just before or just after Docker does what the runner asked for, or at any
    // other moment.
    await ask("list");
    const { promise, resolve } = Promise.withResolvers<void>();
    const target = MOMENTS[Math.floor(Math.random() * MOMENTS.length)];
    atRequest = (moment) => {
      if (moment === target) resolve();
    };
    await Promise.race([promise, Bun.sleep(Math.random() * 2500)]);
    runner?.kill("SIGKILL");
    await runner?.exited;
    boot();
  }
  going = false;
  await Promise.all(workers);
  chaos = false;
  for (const end = Date.now() + 25_000; (await left()).length && Date.now() < end; )
    await Bun.sleep(500);

  const wrong: string[] = [];
  const began = (await inVolume("cat /out/starts 2>/dev/null || true"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "));
  for (const [id, times] of starts)
    if (times > 1) wrong.push(`start was sent ${times} times to ${id}`);
  for (const { owner, execution, facts, quietAt } of done) {
    const mine = began.filter((start) => start[1] === execution);
    if (began.filter((start) => start[0] === owner).length > 1)
      wrong.push(`${owner} ran more than once`);
    if (facts.state === "never_started" && mine.length)
      wrong.push(`${execution} ran, but was reported as never started`);
    if (facts.ending?.known && facts.ending.success && mine.length !== 1)
      wrong.push(`${execution} was reported as done and ran ${mine.length} times`);
    if (mine.some((start) => Number(start[2]) / 1e6 > quietAt + 5))
      wrong.push(`${execution} ran after it was reported as over`);
  }
  const outcomes: Record<string, number> = {};
  for (const { facts } of done) {
    const name =
      facts.state === "never_started"
        ? facts.state
        : !facts.ending?.known
          ? "unclear"
          : facts.ending.success
            ? "success"
            : (facts.ending.reason ?? "failed");
    outcomes[name] = (outcomes[name] ?? 0) + 1;
  }
  console.log(
    `${kills} kills, ${done.length} launches, ${began.length} began, ${trouble.lost} replies lost, ${trouble.late} requests late, ${JSON.stringify(outcomes)}`,
  );
  expect(wrong).toEqual([]);
  expect(await left()).toEqual([]);
  // Otherwise the kills came too early to prove anything.
  expect(began.length).toBeGreaterThan(kills / 10);
  expect(existsSync(join(folder, "runner.db"))).toBe(true);
}
