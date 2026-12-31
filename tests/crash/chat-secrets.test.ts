import { afterAll, beforeAll, expect, test } from "bun:test";
import { CHAT_SECRET_FOLDER } from "@runvo/core";
import { AgentLab } from "./agent-lab";
import { docker, until } from "./lab";

const enabled = process.env.RUNVO_DOCKER === "1";
let lab: AgentLab;
beforeAll(async () => {
  if (!enabled) return;
  lab = new AgentLab();
  await lab.prepare();
  await lab.server();
  await lab.call("agent.sign_in", { agent: "claude", main: true });
  await until(
    "the main agent has a model",
    async () => (await lab.call("chat.settings", {})).model,
  );
}, 90_000);
afterAll(async () => {
  await lab?.close();
}, 60_000);

test.skipIf(!enabled)(
  "the real shim gives Claude a private tmpfs file and removes it at the end of the turn",
  async () => {
    const { id } = await lab.call("chat.open", { kind: "normal" });
    const marker = crypto.randomUUID();
    await lab.call("chat.secret_give", {
      conversation: id,
      name: "TOKEN",
      note: "",
      value: marker,
      destination: { mode: "once" },
    });
    const card = (await lab.call("chat.get", { id })).secretCards?.[0];
    if (!card) throw new Error("Missing secret receipt.");
    const path = `${CHAT_SECRET_FOLDER}/${card.id}/TOKEN`;
    await lab.call("chat.send", {
      to: id,
      text: `run test -s '${path}' && cat '${path}' && touch /workspace/read-secret\nuntil /workspace/release-secret`,
    });
    const container = await until(
      "the agent reads the file",
      async () => {
        const candidates = await lab.detached("container", [
          "--filter",
          "status=running",
          "--filter",
          "label=runvo.role=execution",
        ]);
        for (const container of candidates) {
          if (
            await docker(
              "exec",
              "--user",
              "1000:1000",
              container,
              "test",
              "-f",
              "/workspace/read-secret",
            ).then(
              () => true,
              () => false,
            )
          )
            return container;
        }
      },
      20_000,
    );
    expect(await docker("exec", container, "stat", "-f", "-c", "%T", path)).toBe("tmpfs");
    expect(await docker("exec", container, "stat", "-c", "%a:%u", path)).toBe("400:1000");
    expect(
      await docker("exec", "--user", "1001:1001", container, "test", "-r", path).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    const spool = await until(
      "the shim records the masked output",
      async () => {
        const read = await docker("exec", container, "cat", "/run/runvo-shim/spool.ndjson");
        return read.includes("****") ? read : undefined;
      },
      10_000,
    );
    expect(spool).toContain("****");
    expect(spool.includes(marker)).toBe(false);
    expect((await docker("logs", container)).includes(marker)).toBe(false);
    await docker("exec", "--user", "1000:1000", container, "touch", "/workspace/release-secret");
    await until(
      "the turn ends and the private session is gone",
      async () => {
        const chat = await lab.call("chat.get", { id });
        return chat.messages.some(({ state }) => state === "answered") && !chat.awake;
      },
      20_000,
    );
    await lab.call("chat.send", { to: id, text: "say A fresh turn" });
    const next = await until(
      "the next turn uses the conversation record",
      async () =>
        (await lab.call("chat.get", { id })).messages[1]?.state === "answered" || undefined,
      20_000,
    );
    expect(next).toBe(true);
    const [later] = await lab.detached("container", [
      "--filter",
      "status=running",
      "--filter",
      "label=runvo.role=execution",
    ]);
    if (!later) throw new Error("The next container is gone.");
    const found = await docker(
      "exec",
      "--user",
      "1000:1000",
      later,
      "sh",
      "-c",
      `grep -rl '${marker}' /home/agent/.claude /workspace 2>/dev/null || true`,
    );
    expect(found).toBe("");
  },
  60_000,
);

test.skipIf(!enabled)(
  "the server restart loses a once-only answer before any turn can take it",
  async () => {
    const { id } = await lab.call("chat.open", { kind: "normal" });
    await lab.call("chat.secret_give", {
      conversation: id,
      name: "TOKEN",
      note: "",
      value: crypto.randomUUID(),
      destination: { mode: "once" },
    });
    expect((await lab.call("chat.get", { id })).secretCards?.[0]?.state).toBe("pending");
    await lab.server();
    expect((await lab.call("chat.get", { id })).secretCards?.[0]?.state).toBe("again");
    await lab.call("chat.send", { to: id, text: "say Ready again" });
    const finished = await until(
      "the next turn ends",
      async () =>
        (await lab.call("chat.get", { id })).messages.find(({ state }) => state === "answered"),
      20_000,
    );
    expect(JSON.stringify(finished.reply)).toContain("Ready again");
  },
  60_000,
);
