import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { id } from "@runvo/core";
import { command, reader, run, save } from "./host";
import { cleanInterruptedRehearsal, unfinishedDeploy } from "./watch";

const systemctl = ["systemctl", "--user"];
// systemd expands specifiers even inside quotes. ':' disables environment substitution.
const quote = (path: string) => JSON.stringify(path.replaceAll("%", "%%"));

export async function control(root: string, action: string | undefined) {
  const state = `${root}/.runvo`;
  const settings = `${state}/deployer.json`;
  const name = `runvo-deployer-${Bun.hash(root).toString(16)}.service`;
  const units = `${process.env.XDG_CONFIG_HOME || `${homedir()}/.config`}/systemd/user`;
  const file = `${units}/${name}`;
  if (!["on", "off", "status"].includes(action ?? ""))
    throw Error("Usage: ./deployer on|off|status");
  if (!Bun.which("systemctl") || (await command(root, [...systemctl, "show-environment"])).code)
    throw Error("This computer has no working systemd user session.");
  const service = (verb: string, ...args: string[]) =>
    run(root, [...systemctl, verb, ...args], `systemd could not ${verb} the deployer.`);
  if (action === "status") {
    const enabled = await command(root, [...systemctl, "is-enabled", name]);
    const live = await command(root, [...systemctl, "is-active", name]);
    console.log(
      `Deployer is ${enabled.code === 0 ? "enabled" : "off"}${live.code === 0 ? " and running" : ""}.`,
    );
    if (existsSync(file)) console.log(`Journal: journalctl --user -u ${name}`);
    return;
  }
  const ensureIdle = () => {
    if (unfinishedDeploy(root))
      throw Error(
        "A deploy or update is unfinished. Check ./deployer status and .runvo/deploys.log, then try again.",
      );
  };

  const stop = async () => {
    ensureIdle();
    await service("stop", name);
    try {
      ensureIdle();
    } catch (error) {
      await service("start", name);
      throw error;
    }
  };
  if (action === "off") {
    ensureIdle();
    if (existsSync(file)) {
      await stop();
      await service("disable", name);
      rmSync(file);
      await service("daemon-reload");
    }
    await cleanInterruptedRehearsal(root);
    rmSync(settings, { force: true });
    console.log("Deployer is off.");
    return;
  }
  const linger = await command(root, [
    "loginctl",
    "show-user",
    String(process.getuid?.()),
    "--property=Linger",
    "--value",
  ]);
  if (linger.code || linger.out !== "yes")
    throw Error(
      "Enable lingering for your user with loginctl enable-linger before switching on the deployer.",
    );
  const lines = createInterface({ input: process.stdin, terminal: false });
  const answers = lines[Symbol.asyncIterator]();
  let key: string;
  let pipeline: string;
  try {
    console.error('Runvo access key with may: "read" (one line):');
    const tty = process.stdin.isTTY;
    if (tty && Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" }).exitCode !== 0)
      throw Error("Could not hide the key input. Pass the key and pipeline ID on stdin.");
    try {
      key = (await answers.next()).value?.trim() ?? "";
    } finally {
      if (tty) {
        Bun.spawnSync(["stty", "echo"], { stdin: "inherit" });
        console.error();
      }
    }
    console.error("Deploy Runvo pipeline ID (one line):");
    pipeline = (await answers.next()).value?.trim() ?? "";
  } finally {
    lines.close();
  }
  if (!key || !pipeline) throw Error("Enter the key and the pipeline ID on separate lines.");
  const pipelineId = id<"pipeline">().safeParse(pipeline).data;
  if (!pipelineId) throw Error("Enter the Deploy Runvo pipeline ID.");
  const { call } = await reader(root, { key, pipeline: pipelineId });
  if ((await call("pipeline.get", { id: pipelineId })).name !== "Deploy Runvo")
    throw Error("Choose the Deploy Runvo pipeline.");
  await run(
    root,
    ["gh", "auth", "status", "--hostname", "github.com"],
    "Sign in to GitHub with gh on this computer.",
  );
  const flock = Bun.which("flock");
  if (!flock) throw Error("Install flock before enabling the deployer.");
  ensureIdle();
  if (existsSync(file)) await stop();
  mkdirSync(state, { recursive: true, mode: 0o700 });
  mkdirSync(units, { recursive: true });
  save(settings, { key, pipeline });
  writeFileSync(
    file,
    `[Unit]
Description=Runvo deployer

[Service]
Environment=${quote(`PATH=${process.env.PATH ?? "/usr/bin:/bin"}`)}
ExecStart=:${quote(flock)} --no-fork --nonblock ${quote(`${state}/deployer.lock`)} ${quote(process.execPath)} ${quote(`${root}/deploy/watch.ts`)}
KillMode=mixed
TimeoutStopSec=infinity
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`,
  );
  await service("daemon-reload");
  await service("enable", "--now", name);
  console.log("Deployer is enabled. Start Deploy Runvo by hand in Runvo.");
}

if (import.meta.main) {
  try {
    await control(resolve(import.meta.dir, ".."), process.argv[2]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not configure the deployer.");
    process.exitCode = 1;
  }
}
