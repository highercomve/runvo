// `./setup password` with a real server and database. Only `docker` is replaced: it runs the
// command here instead of inside the container.
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { serveBackupSocket } from "../../apps/server/src/backup-socket";
import { realClock } from "../../apps/server/src/clock";
import { serve } from "../../apps/server/src/web";
import { LIVE_PATH } from "../../packages/api/src/index";
import type { RequestId } from "../../packages/core/src/index";
import { createStore, openStore } from "../../packages/db/src/store";
import { makeServices } from "../../packages/services/src/index";
import { fakeAgents, fakeBackend, fakeFiles, fakeLogs } from "../fakes/src/index";

const REPO = resolve(import.meta.dir, "../..");
const ID = "password-test";
const OLD = "the forgotten password";
const NEW = "a brand new password";
const mib = 1024 * 1024;
const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0).reverse()) end();
});

async function start({ owner = true, running = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "runvo-password-"));
  ends.push(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(REPO, "setup"), join(root, "setup"));
  cpSync(join(REPO, "docker/agent-home.sh"), join(root, "docker/agent-home.sh"));
  writeFileSync(join(root, ".runvo.env"), `RUNVO_INSTALLATION=${ID}\nRUNVO_HOME=${root}\n`);
  mkdirSync(join(root, "bin"));
  const docker = join(root, "bin/docker");
  const calls = join(root, "calls");
  // `docker ps -q` finds the server of this installation only, after a step whose image calls
  // itself "server" unless the role is asked for. `docker exec -i <server> ...` runs the rest.
  writeFileSync(
    docker,
    `#!/bin/bash
printf '%s\\n' "$*" >> "${calls}"
case "$1 $2" in
  "ps -q") if [ "${running}" = true ] && [[ "$*" == *"label=runvo.installation=${ID} "* ]]; then
    [[ "$*" == *"label=runvo.role=service "* ]] || echo step-with-a-server-label
    echo server-of-this-folder
  fi ;;
  "ps -a") ;;
  "exec -i") [ "$3" = server-of-this-folder ] || exit 1; shift 3; cd "${REPO}"; exec "$@" ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(docker, 0o755);

  const database = join(root, "app.db");
  createStore(database, ID, mib);
  const open = () => openStore(database, mib, ID);
  const store = open();
  let closed = false;
  const close = () => {
    if (!closed) store.close();
    closed = true;
  };
  ends.push(close);
  const [files, backend] = [fakeFiles(), fakeBackend()];
  const services = makeServices({
    store,
    files,
    backend,
    logs: fakeLogs(),
    clock: realClock,
    agents: fakeAgents,
  });
  const socket = join(root, "backup.sock");
  const local = serveBackupSocket(socket, services);
  ends.push(() => local.stop());
  const address = "http://localhost:8080";
  const web = await serve(
    { services, store, files, backend, pages: root, clock: realClock },
    { listener: "local", address, port: 0, hostname: "127.0.0.1" },
  );
  ends.push(() => web.stop());
  const { people } = services;
  if (owner)
    await people.open(
      { code: people.setUpCode() ?? "", name: "Owner", password: OLD },
      "local",
      "1.1.1.1",
    );

  const env = {
    ...process.env,
    PATH: [join(root, "bin"), dirname(process.execPath), process.env.PATH].join(delimiter),
    RUNVO_BACKUP_SOCKET: socket,
  };
  async function reset(typed: (string | Uint8Array<ArrayBuffer>)[], args: string[] = []) {
    const child = Bun.spawn([join(root, "setup"), "password", ...args], {
      env,
      stdin: new Blob(typed.flatMap((line) => [line, "\n"])),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, text: out + err };
  }

  const signIn = async (password: string) =>
    (await people.open({ password }, "local", "1.1.1.1")).ok;
  return {
    root,
    env,
    calls: () => readFileSync(calls, "utf8"),
    url: `http://127.0.0.1:${web.port}`,
    store,
    open,
    close,
    people,
    reset,
    signIn,
  };
}

test("sets the password in the running server and in its database, ends sessions and keeps keys", async () => {
  const lab = await start();
  const user = lab.store.read((tx) => tx.table("users").find()[0]?.id);
  const session = await lab.people.open({ password: OLD }, "local", "1.1.1.1");
  if (!user || !session.ok) throw new Error("not signed in");
  const key = await lab.people["person.make_key"](
    { actor: { user }, entry: "app" },
    { name: "Laptop", may: "read", projects: "all" },
    "r1" as RequestId,
  );
  if (!key.ok) throw new Error("no key");
  const live = await fetch(`${lab.url}${LIVE_PATH}?topics=%5B%22overview%22%5D`, {
    headers: { cookie: `runvo-8080=${session.value.cookie}` },
  });
  expect(live.status).toBe(200);
  const ended = live.text().then(
    () => "ended",
    () => "ended",
  );

  const done = await lab.reset([NEW, NEW]);
  expect(done).toEqual({
    code: 0,
    text: "The new password is set. All browsers are signed out.\n",
  });
  expect(lab.calls()).not.toContain(NEW);

  // An open page ends now, not at its next beat.
  expect(await Promise.race([ended, Bun.sleep(3000).then(() => "still open")])).toBe("ended");
  expect(lab.people.callerOf({ cookie: session.value.cookie, write: false }, "local").ok).toBe(
    false,
  );
  expect(lab.people.callerByKey(key.value.key, "local", "1.1.1.1").ok).toBe(true);
  expect(await lab.signIn(OLD)).toBe(false);
  expect(await lab.signIn(NEW)).toBe(true);

  lab.close();
  const saved = lab.open();
  try {
    const secret = saved.read((tx) => tx.table("users").find()[0]?.secret) ?? "";
    expect(await Bun.password.verify(NEW, secret)).toBe(true);
    expect(saved.read((tx) => tx.table("api_keys").find())).toHaveLength(1);
    expect(
      saved
        .read((tx) => tx.table("audit").find())
        .filter(({ action }) => action === "person.reset_password"),
    ).toHaveLength(1);
  } finally {
    saved.close();
  }
});

test("two different entries and a short password change nothing", async () => {
  const lab = await start();
  const different = await lab.reset([NEW, `${NEW}!`]);
  expect(different.code).toBe(1);
  expect(different.text).toBe("The two passwords are different. Nothing was changed.\n");
  const short = await lab.reset(["elevenchars", "elevenchars"]);
  expect(short.code).toBe(1);
  expect(short.text).toBe("Use a password of 12 to 1000 characters.\n");
  expect(await lab.signIn(OLD)).toBe(true);
});

test("a password that isn't UTF-8 changes nothing, one with an umlaut works", async () => {
  const lab = await start();
  const latin1 = new Uint8Array(Buffer.from("pässword-long", "latin1"));
  const refused = await lab.reset([latin1, latin1]);
  expect(refused.code).toBe(1);
  expect(refused.text).toContain("does not send UTF-8");
  expect(await lab.signIn(OLD)).toBe(true);
  expect((await lab.reset(["pässword-long", "pässword-long"])).code).toBe(0);
  expect(await lab.signIn("pässword-long")).toBe(true);
});

test("without an owner it says so", async () => {
  const lab = await start({ owner: false });
  const none = await lab.reset([NEW, NEW]);
  expect(none.code).toBe(1);
  expect(none.text).toStartWith("There is no owner yet.");
});

test("a password in the command is refused, and a stopped or missing installation is explained", async () => {
  const lab = await start({ running: false });
  const argument = await lab.reset([], [NEW]);
  expect(argument.code).toBe(1);
  expect(argument.text).toContain("Usage: ./setup password");
  expect(argument.text).not.toContain(NEW);
  expect((await lab.reset([NEW, NEW])).text).toContain("Run ./start");
  rmSync(join(lab.root, ".runvo.env"));
  expect((await lab.reset([NEW, NEW])).text).toContain("Run ./setup first");
});

test("a terminal never shows what is typed", async () => {
  const lab = await start();
  let shown = "";
  const child = Bun.spawn([join(lab.root, "setup"), "password"], {
    env: lab.env,
    terminal: {
      data(terminal, data) {
        const before = shown;
        shown += new TextDecoder().decode(data);
        for (const prompt of [
          "New password (at least 12 characters): ",
          "The same password again: ",
        ])
          if (!before.includes(prompt) && shown.includes(prompt)) terminal.write(`${NEW}\n`);
      },
    },
  });
  expect(await child.exited).toBe(0);
  child.terminal?.close();
  expect(shown).toContain("The same password again: ");
  expect(shown).toContain("The new password is set.");
  expect(shown).not.toContain(NEW);
  expect(await lab.signIn(NEW)).toBe(true);
});
