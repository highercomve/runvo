import { rmSync } from "node:fs";
import { address, clientAt, envOf, run, sameBuild, updateEnv } from "./host";

export type Rehearsal = { run: string; from: string; commit: string; label: string };

export const labRoot = (root: string, label: string) => {
  if (!/^rehearsal-[a-f0-9]{24}$/.test(label))
    throw Error("The rehearsal name is unreadable. Check the deployer state.");
  return `${root}/.runvo/${label}`;
};

export async function cleanLab(root: string, label: string) {
  const lab = labRoot(root, label);
  const options = { signal: AbortSignal.timeout(2 * 60_000) };
  const filter = `label=runvo.test=${label}`;
  const problem = `Could not remove rehearsal ${label}. Check its Docker resources before continuing.`;
  for (const [kind, list, format] of [
    ["container", ["ps", "-a"], "{{.Names}}"],
    ["network", ["network", "ls"], "{{.Name}}"],
    ["volume", ["volume", "ls"], "{{.Name}}"],
    ["image", ["image", "ls"], "{{.Repository}}:{{.Tag}}"],
  ] as const) {
    const names = await run(
      root,
      ["docker", ...list, "--filter", filter, "--format", format],
      problem,
      options,
    );
    for (const name of names.split("\n").filter((name) => name && !name.includes("<none>"))) {
      await run(
        root,
        ["docker", kind, "rm", ...(kind === "container" ? ["-f"] : []), "--", name],
        problem,
        options,
      );
    }
    if (kind === "image") {
      const untagged = await run(
        root,
        [
          "docker",
          "image",
          "ls",
          "-q",
          "--filter",
          filter,
          "--filter",
          "dangling=true",
          "--no-trunc",
        ],
        problem,
        options,
      );
      for (const id of new Set(untagged.split("\n").filter(Boolean)))
        await run(root, ["docker", "image", "rm", "--", id], problem, options);
    }
  }
  rmSync(lab, { recursive: true, force: true });
}

async function smoke(
  lab: string,
  password: string,
  commit: string,
  signal: AbortSignal,
  setupCode?: string,
) {
  const call = clientAt(address(lab), { localSession: true, signal });
  if (setupCode)
    await call("person.set_up", { code: setupCode, name: "Rehearsal owner", password });
  else await call("person.sign_in", { password });
  if (!sameBuild((await call("system.about", {})).parts, commit))
    throw Error("The rehearsal services report different commits.");
  const project = await call("project.save", { name: "Deploy rehearsal" });
  const pipeline = await call("pipeline.save", {
    project: project.id,
    yaml: "version: 1\nname: Rehearsal smoke test\nsteps:\n  - id: one\n    type: script\n    image: alpine:3.22\n    network: []\n    run: echo Rehearsal passed\n",
  });
  const started = await call("start.now", { pipeline: pipeline.id, inputs: {} });
  if (!started.run) throw Error("The rehearsal smoke test did not start.");
  for (const end = Date.now() + 120_000; Date.now() < end; ) {
    signal.throwIfAborted();
    const result = await call("run.get", { id: started.run });
    if (result.state === "succeeded") return;
    if (["failed", "stopped", "lost"].includes(result.state))
      throw Error("The rehearsal step did not succeed. See the deployer journal.");
    await Bun.sleep(1000);
  }
  throw Error("The rehearsal step did not finish in two minutes.");
}

export async function rehearse(
  root: string,
  { from, commit, label }: Rehearsal,
  signal = AbortSignal.timeout(40 * 60_000),
) {
  const lab = labRoot(root, label);
  const env = { ...updateEnv(lab), RUNVO_BUILD_LABEL: `runvo.test=${label}` };
  const git = (cwd: string, ...args: string[]) =>
    run(
      cwd,
      ["git", "-c", "core.hooksPath=/dev/null", ...args],
      "Could not prepare the rehearsal checkout.",
      { signal },
    );

  const docker = (...args: string[]) =>
    run(lab, ["docker", ...args], "Could not prepare the rehearsal services.", {
      env,
      show: true,
      signal,
    });
  await git(root, "clone", "--shared", "--no-checkout", "--", root, lab);
  await git(lab, "checkout", "--detach", from);
  await run(lab, ["./setup"], "Rehearsal setup failed. See the deployer journal.", {
    env,
    show: true,
    signal,
  });
  const values = envOf(lab);
  const id = values.RUNVO_INSTALLATION;
  if (
    !id ||
    !/^[a-f0-9]{32}$/.test(id) ||
    values.RUNVO_TEST_ID !== label ||
    values.RUNVO_PROJECT !== `runvo-${id.slice(0, 12)}`
  )
    throw Error("Rehearsal setup did not create its own installation.");
  const server = values.RUNVO_SERVER_IMAGE;
  if (server !== `runvo-${id.slice(0, 12)}-server:local`)
    throw Error("Rehearsal setup did not create its own server image.");
  const password = crypto.randomUUID();
  const compose = [
    "compose",
    "-p",
    values.RUNVO_PROJECT,
    "-f",
    "docker/compose.prod.yml",
    "--env-file",
    ".runvo.env",
  ];
  await docker(
    ...compose,
    "up",
    "-d",
    "--wait",
    "--wait-timeout",
    "90",
    "proxy",
    "runner",
    "server",
  );
  const logs = await run(
    lab,
    ["docker", ...compose, "logs", "--no-color", "--no-log-prefix", "server"],
    "Could not read the disposable server's setup code.",
    { env, signal },
  );
  const code = [...logs.matchAll(/^Setup code, valid for 15 minutes: (\S+)\s*$/gm)].at(-1)?.[1];
  if (!code) throw Error("The disposable server did not issue a setup code.");
  await smoke(lab, password, from, signal, code);
  await git(lab, "merge", "--ff-only", commit);
  // A fresh lab has no production secrets or recovery key.
  await run(
    lab,
    ["./update", "--without-recovery-key"],
    "Rehearsal update failed. See the deployer journal.",
    { env, show: true, signal },
  );
  await smoke(lab, password, commit, signal);
}
