import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { id, KNOWLEDGE_REVIEW_AGE, type Result } from "@runvo/core";
import { cleanUp, lab, token as shimToken, until } from "../../apps/shim/src/lab-line";
import { connectShim } from "../../packages/backend/src/shim";
import { createStore, openStore } from "../../packages/db/src/store";
import type { Row } from "../../packages/ports/src";
import { makeLines } from "../../packages/services/src/agents/line";
import { story } from "../../packages/services/src/agents/story.test";
import { addVersion, makeKnowledge } from "../../packages/services/src/knowledge";
import {
  ageKnowledge,
  fittingKnowledge,
  knowledgeCall,
  recordKnowledgeUse,
} from "../../packages/services/src/knowledge/tools";
import { agent, who } from "../../packages/services/src/runs/world.test";
import { fakeClock } from "../fakes/src/clock";
import { fakeVault } from "../fakes/src/vault";

cleanUp();

const take = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.problems[0]?.text);
  return result.value;
};

const title = "Redis persistence";
const firstLine = "Use a separate cache directory.";
const lastLine = "Restore the original directory at the end.";

const note = {
  title,
  body: `${firstLine}\n${"Cache files are disposable. ".repeat(140)}${lastLine}`,
  appliesWhen: "When building with Redis.",
};

const longRef = `https://example.com/${"cache".repeat(175)}`;
const source = "https://example.com/cache";

const newNote = {
  title: "Redis reports",
  body: "Keep reports outside the cache.",
  applies_when: "When building reports.",
  topic: "Redis",
  kind: "finding",
  from_internet: true,
  sources: [{ kind: "link", ref: source }],
};

test("the fake CLI calls every knowledge tool through the shim and only owner-approved changes take effect", async () => {
  const s = await story([agent("one", "    knowledge: suggest\n")], {
    think: () => ({ asks: ["Wait?"] }),
  });
  await s.becomes("waiting_input");
  const attempt = s.latest();
  const { run, row, owner, project } = s.world.store.read((tx) => ({
    run: tx.table("runs").get(s.run),
    row: tx.table("executions").find({ run: s.run })[0],
    owner: tx.table("users").find()[0],
    project: tx.table("projects").find()[0],
  }));
  if (!run || !row || !owner || !project) throw new Error("Missing run setup");
  const at = lab({ execution: row.id, remember: true, knowledge: "suggest" });
  const folder = join(at.folder, "steps");
  mkdirSync(folder);
  const shimFolder = join(folder, row.id);
  renameSync(join(at.folder, "shim"), shimFolder);
  writeFileSync(join(shimFolder, "token"), shimToken);
  const file = join(at.folder, "app.db");
  createStore(file, undefined, 1024 * 1024);
  const store = openStore(file, 1024 * 1024);
  const clock = fakeClock(s.world.clock.now() + 10_000);
  const outside = id<"project">().parse(clock.newId());
  const otherRun = id<"run">().parse(clock.newId());
  const privateEntry = id<"knowledge">().parse(clock.newId());
  const global = id<"knowledge">().parse(clock.newId());
  const local = id<"knowledge">().parse(clock.newId());
  const hidden = ["t", "l", "e"].join("");
  const vault = fakeVault();
  const secretId = id<"secret">().parse(clock.newId());
  store.change((tx) => {
    tx.table("users").add(owner);
    tx.table("projects").add(project);
    tx.table("runs").add(run);
    tx.table("runs").add({ ...run, project: outside, id: otherRun, state: "failed" });
    tx.table("executions").add({
      ...row,
      spool: 0,
      facts: row.facts && { ...row.facts, state: "running" },
    });
    tx.table("secrets").add({
      id: secretId,
      name: "FIXTURE",
      version: 1,
      sealed: vault.seal(hidden, secretId, 1),
      old: [],
      on: true,
      createdAt: clock.now(),
      createdBy: who.actor,
    });
    for (const [id, project_id, name] of [
      [local, run.project, title],
      [global, null, "Redis global checks"],
      [privateEntry, outside, "Redis private details"],
    ] as const) {
      const item: Row<"knowledge_items"> = {
        id,
        project_id,
        kind: "lesson",
        state: "in_use",
        version: 1,
        created_at: clock.now(),
        confirmed_at: clock.now(),
        ...(id === global && { from_internet: 1 }),
      };
      tx.table("knowledge_items").add(item);
      addVersion(tx, clock, item, { ...note, title: name }, who.actor);
    }
    tx.table("knowledge_sources").add({
      id: clock.newId(),
      item_id: local,
      version: 1,
      kind: "link",
      ref: longRef,
      seen_at: clock.now(),
    });
    tx.table("executions").add({
      ...row,
      id: id<"execution">().parse(clock.newId()),
      agent: "codex",
      observedRunning: undefined,
      facts: row.facts && { ...row.facts, state: "possibly_started" },
    });
    tx.table("executions").add({
      ...row,
      id: id<"execution">().parse(clock.newId()),
      agent: "agy",
      observedRunning: undefined,
      facts: row.facts && {
        ...row.facts,
        state: "over",
        ending: { known: true, success: false, endedBeforeSignal: false },
      },
    });
  });
  const knowledge = makeKnowledge({ ...s.world, store, clock, backend: s.world.runner }, () =>
    s.services(),
  );
  const inbox = async () =>
    take(await knowledge["knowledge.search"](who, { state: "suggested" }, s.next())).items;

  const decide = async (
    item: { id: typeof local; version: number },
    decision: "approve" | "reject",
    reason?: string,
  ) =>
    take(
      await knowledge["knowledge.decide"](
        who,
        { items: [{ id: item.id, version: item.version }], decision, reason },
        s.next(),
      ),
    );
  at.start({ LAB_SHIM_FOLDER: shimFolder });
  const socket = join(shimFolder, "control.sock");
  await until("socket ready", () => existsSync(socket));
  const backend = { ...s.world.runner, connect_shim: () => connectShim(at.folder, row.id) };
  const lines = makeLines({ ...s.world, store, clock, backend, vault });
  void lines.follow(row.id);
  await until("production line has read the shim spool", () =>
    store.read((tx) => (tx.table("executions").get(row.id)?.spool ?? 0) > 0),
  );
  const answers = () =>
    store.read((tx) =>
      tx
        .table("activities")
        .find({ attempt: attempt.id })
        .reverse()
        .flatMap(({ activity }) => {
          if (activity.kind !== "memory" || !Array.isArray(activity.result)) return [];
          const text: unknown = activity.result[0]?.text;
          return typeof text === "string" ? [{ text, sent: activity.status === "done" }] : [];
        }),
    );

  const mcp = (name: string, args: object, requestId?: number) =>
    `mcp ${JSON.stringify({ name, arguments: args, requestId })}`;
  try {
    const sent = await lines.send(row.id, {
      id: "first",
      do: "message",
      text: [
        mcp("search_knowledge", { words: "Redis" }),
        mcp("read_knowledge", { entry: privateEntry }),
        mcp("read_knowledge", { entry: local }),
        mcp("read_knowledge", { entry: local, section: "sources" }),
        mcp("ask_history", { pipeline: "Build" }),
        mcp("knowledge_feedback", {
          entry: local,
          verdict: "wrong",
          sentence: "The test uses its own directory.",
        }),
        mcp("remember", { ...newNote, sources: [] }),
        mcp("remember", { title: hidden, applies_when: newNote.applies_when, body: newNote.body }),
        mcp("remember", { ...newNote, topic: ["-----BEGIN", "PRIVATE KEY-----"].join(" ") }),
        mcp("remember", newNote, 800),
        mcp("remember", Object.fromEntries(Object.entries(newNote).reverse()), 801),
        mcp("suggest_change", {
          entry: local,
          change: "edit",
          body: "Use the build directory.",
          reason: "The cache is moved.",
        }),
        mcp("link_knowledge", { entry: local, other: global, relation: "supports" }),
        mcp("link_knowledge", { entry: local, other: global, relation: "part_of" }),
        mcp("link_knowledge", { entry: local, other: privateEntry, relation: "supports" }),
        mcp("search_knowledge", { words: "reports" }),
        "say Ready",
      ].join("\n"),
    });
    expect(sent).toEqual({ done: true });
    await until("all tools returned", () => answers().length === 16);
    const [
      search,
      denied,
      read,
      sourcePage,
      history,
      feedback,
      noLink,
      secret,
      token,
      saved,
      retry,
      proposed,
      linked,
      partOf,
      privateLink,
      pending,
    ] = answers();
    expect(search?.text).toContain(title);
    expect(search?.text).toContain("Redis global checks");
    expect(search?.text).not.toContain("Redis private details");
    expect(denied?.sent).toBe(false);
    expect(read?.text).toContain(firstLine);
    expect(sourcePage?.text).toContain(longRef);
    const bodyOffset = Number(read?.text.match(/"next":\{"body":(\d+)/)?.[1]);
    expect(bodyOffset).toBeGreaterThan(0);
    expect(history?.text).not.toContain("codex");
    expect(history?.text).not.toContain("agy");
    expect(history?.text).toContain('"failed":0');
    expect(feedback?.sent).toBe(true);
    expect(noLink?.text).toContain("needs a link");
    expect(secret?.text).toContain("may contain a secret");
    expect(token?.text).toContain("may contain a secret");
    expect(saved).toEqual(retry);
    expect(proposed?.sent).toBe(true);
    expect(linked?.sent).toBe(true);
    expect(partOf?.sent).toBe(true);
    expect(privateLink?.sent).toBe(false);
    expect(pending?.text).not.toContain("Redis reports");
    const suggestions = await inbox();
    expect(suggestions).toHaveLength(4);
    const created = suggestions.find(({ kind }) => kind === "finding");
    const edit = suggestions.find(({ proposal }) => proposal?.action === "edit");
    const link = suggestions.find(({ proposal }) => proposal?.action === "supports");
    const part = suggestions.find(({ proposal }) => proposal?.action === "part_of");
    if (!created || !edit || !link || !part) throw new Error("Missing proposal");
    expect(created.sources?.[0]?.ref).toBe(source);
    expect(edit.proposal?.before.body).toBe(note.body);
    expect(edit.body).toBe("Use the build directory.");
    expect(link.proposal?.otherTitle).toBe("Redis global checks");
    await decide(created, "reject", "Only temporary.");
    const nextAttempt = { ...attempt, id: id<"attempt">().parse(clock.newId()) };
    store.change((tx) => {
      const reply = knowledgeCall(
        tx,
        clock,
        {
          id: "a".repeat(64),
          tool: "link_knowledge",
          args: {
            entry: local,
            other: global,
            relation: "supports",
            reason: "Equivalent proposal.",
          },
        },
        { ...row, attempt: nextAttempt.id },
        run,
        nextAttempt,
        () => false,
      );
      expect(reply.text).toContain("already in the Inbox");
    });
    await decide(link, "approve");
    await decide(part, "approve");
    expect(
      store
        .read((tx) => tx.table("knowledge_links").find())
        .map(({ relation }) => relation)
        .sort(),
    ).toEqual(["part_of", "supports"]);
    const linkedHistory = take(
      await knowledge["knowledge.get"](who, { id: global }, s.next()),
    ).proposals;
    expect(linkedHistory).toContainEqual(
      expect.objectContaining({
        id: link.id,
        action: "supports",
        version: 1,
        otherTitle: title,
        decisions: [
          expect.objectContaining({
            decision: "approve",
            actor: who.actor,
            at: expect.any(Number),
          }),
        ],
      }),
    );
    await until("first turn ended", () =>
      readFileSync(join(shimFolder, "spool.ndjson"), "utf8").includes('"is":"turn_ended"'),
    );
    await lines.send(row.id, {
      id: "second",
      do: "message",
      text: [
        mcp("search_knowledge", { words: "reports", rejected: true }),
        mcp("remember", {
          ...newNote,
          title: "Different text at the same source",
          from_internet: false,
          sources: [{ kind: "issue", ref: "https://EXAMPLE.com:443/cache#notes" }],
        }),
        mcp("read_knowledge", { entry: local, section: "body", offset: bodyOffset }),
        mcp("read_knowledge", { entry: local }),
        mcp("suggest_change", { entry: local, change: "wrong", reason: "Outdated." }),
        "say Done",
      ].join("\n"),
    });
    await until("follow-up tools returned", () => answers().length === 21);
    expect(answers()[16]?.text).toContain("Only temporary.");
    expect(answers()[17]?.text).toContain("already rejected");
    expect(answers()[18]?.text).toContain(lastLine);
    expect(answers()[19]?.text).toContain('"relation":"supports"');
    const wrong = (await inbox()).find(({ proposal }) => proposal?.action === "wrong");
    if (!wrong) throw new Error("Missing retirement proposal");
    await decide(wrong, "reject");
    store.change((tx) => {
      const response = knowledgeCall(
        tx,
        clock,
        {
          id: "b".repeat(64),
          tool: "suggest_change",
          args: { entry: local, change: "wrong", reason: "Still outdated." },
        },
        row,
        run,
        attempt,
        () => false,
      );
      expect(response.text).toContain("already rejected");
    });
    await decide(edit, "approve");
    expect(store.read((tx) => tx.table("knowledge_versions").get(`${local}/1`)?.body)).toBe(
      note.body,
    );
    expect(store.read((tx) => tx.table("knowledge_versions").get(`${local}/2`)?.body)).toBe(
      edit.body,
    );
    store.change((tx) => {
      const response = knowledgeCall(
        tx,
        clock,
        {
          id: "c".repeat(64),
          tool: "suggest_change",
          args: {
            entry: local,
            other: global,
            change: "replaces",
            reason: "Use the global instructions.",
          },
        },
        row,
        run,
        attempt,
        () => false,
      );
      expect(response.sent).toBe(true);
    });
    const replacement = (await inbox())[0];
    if (!replacement) throw new Error("Missing replacement proposal");
    await decide(replacement, "approve");
    expect(store.read((tx) => tx.table("knowledge_items").get(local)?.state)).toBe("retired");
    expect(store.read((tx) => tx.table("knowledge_items").get(global)?.state)).toBe("in_use");

    expect(store.read((tx) => tx.table("knowledge_uses").find({ item_id: global }))).toEqual([]);
    const fitting = store.read((tx) => fittingKnowledge(tx, project.id, "Redis"));
    expect(fitting?.fittingKnowledge.map(({ id }) => id)).toEqual([global]);
    store.change((tx) => recordKnowledgeUse(tx, clock, row, { id: global, version: 1 }, "given"));
    clock.pass(KNOWLEDGE_REVIEW_AGE);
    store.change((tx) => ageKnowledge(tx, clock, project.id));
    expect(store.read((tx) => fittingKnowledge(tx, project.id, "Redis"))).toBeUndefined();
    const confirmation = (await inbox())[0];
    if (!confirmation) throw new Error("Missing confirmation");
    expect(confirmation.proposal?.action).toBe("confirm");
    const confirmationHistory = take(
      await knowledge["knowledge.get"](who, { id: global }, s.next()),
    ).proposals;
    expect(confirmationHistory).toContainEqual(
      expect.objectContaining({
        id: confirmation.id,
        version: 1,
        action: "confirm",
        actor: { service: "app", id: global },
        at: expect.any(Number),
        reason: expect.stringContaining("90 days"),
      }),
    );
    await decide(confirmation, "approve");
    expect(
      store.read((tx) => fittingKnowledge(tx, project.id, "Redis"))?.fittingKnowledge,
    ).toHaveLength(1);
    clock.pass(1);
    const feedbackRequest = {
      tool: "knowledge_feedback",
      id: "feedback",
      args: { entry: global, verdict: "wrong", sentence: "The check was removed." },
    } as const;
    store.change((tx) => {
      expect(knowledgeCall(tx, clock, feedbackRequest, row, run, attempt, () => false).sent).toBe(
        true,
      );
      expect(knowledgeCall(tx, clock, feedbackRequest, row, run, attempt, () => false).sent).toBe(
        true,
      );
      expect(tx.table("knowledge_items").get(global)?.state).toBe("in_use");
      const nextRun = { ...run, id: id<"run">().parse(clock.newId()) };
      const nextAttempt = { ...attempt, id: id<"attempt">().parse(clock.newId()) };
      const nextRow = { ...row, run: nextRun.id, attempt: nextAttempt.id };
      tx.table("runs").add(nextRun);
      recordKnowledgeUse(tx, clock, nextRow, { id: global, version: 1 }, "given");
      expect(
        knowledgeCall(tx, clock, feedbackRequest, nextRow, nextRun, nextAttempt, () => false).sent,
      ).toBe(true);
      expect(tx.table("knowledge_items").get(global)?.state).toBe("in_use");
      for (const trust of ["untrusted", "run_as_trusted"] as const) {
        const refused = knowledgeCall(
          tx,
          clock,
          { id: "untrusted", tool: "remember", args: newNote },
          row,
          { ...run, trust },
          attempt,
          () => false,
        );
        expect(refused.sent).toBe(false);
      }
    });
    const originalUse = store.read(
      (tx) => tx.table("knowledge_uses").find({ item_id: global, run_id: run.id })[0],
    );
    if (!originalUse) throw new Error("Missing recorded use");
    clock.pass(KNOWLEDGE_REVIEW_AGE);
    store.change((tx) => recordKnowledgeUse(tx, clock, row, { id: global, version: 1 }, "given"));
    expect(
      store.read((tx) => tx.table("knowledge_uses").find({ item_id: global, run_id: run.id })),
    ).toEqual([{ ...originalUse, at: clock.now() }]);
    const report = (await inbox()).find(({ proposal }) => proposal?.action === "feedback");
    if (!report) throw new Error("Missing wrong feedback review");
    expect(report.wrongReports).toEqual([
      { id: expect.any(String), run: expect.any(String), sentence: feedbackRequest.args.sentence },
      { id: expect.any(String), run: expect.any(String), sentence: feedbackRequest.args.sentence },
    ]);
    const review = async (decision: "keep" | "retire", edit?: typeof note) => {
      const shown = (await inbox()).find(({ proposal }) => proposal?.action === "feedback");
      if (!shown) throw new Error("Missing wrong feedback review");
      take(
        await knowledge["knowledge.decide"](
          who,
          { items: [{ id: shown.id, version: shown.version }], decision, edit },
          s.next(),
        ),
      );
    };

    const reportFromNewAttempt = () =>
      store.change((tx) => {
        const nextRun = { ...run, id: id<"run">().parse(clock.newId()) };
        const nextAttempt = { ...attempt, id: id<"attempt">().parse(clock.newId()) };
        const nextRow = { ...row, run: nextRun.id, attempt: nextAttempt.id };
        const current = tx.table("knowledge_items").get(global);
        if (!current) throw new Error("Missing entry");
        tx.table("runs").add(nextRun);
        recordKnowledgeUse(tx, clock, nextRow, current, "given");
        expect(
          knowledgeCall(tx, clock, feedbackRequest, nextRow, nextRun, nextAttempt, () => false)
            .sent,
        ).toBe(true);
      });
    reportFromNewAttempt();
    await review("keep");
    expect((await inbox()).some(({ wrongReports }) => wrongReports)).toBe(false);
    reportFromNewAttempt();
    expect((await inbox()).some(({ wrongReports }) => wrongReports)).toBe(false);
    reportFromNewAttempt();
    const followUp = (await inbox()).find(({ wrongReports }) => wrongReports);
    expect(followUp?.wrongReports).toHaveLength(2);
    expect(
      followUp?.wrongReports?.some(({ id }) =>
        report.wrongReports?.some((prior) => prior.id === id),
      ),
    ).toBe(false);
    clock.pass(KNOWLEDGE_REVIEW_AGE);
    store.change((tx) => ageKnowledge(tx, clock, project.id));
    expect(store.read((tx) => tx.table("knowledge_items").get(global)?.state)).toBe("still_true");
    await review("keep", { ...note, title: "Corrected Redis guide" });
    expect((await inbox()).some(({ proposal }) => proposal?.action === "confirm")).toBe(false);
    expect(store.read((tx) => tx.table("knowledge_items").get(global))).toMatchObject({
      state: "in_use",
      version: 2,
    });
    reportFromNewAttempt();
    expect((await inbox()).some(({ wrongReports }) => wrongReports)).toBe(false);
    reportFromNewAttempt();
    await review("retire");
    expect(store.read((tx) => tx.table("knowledge_items").get(global)?.state)).toBe("retired");
    store.change((tx) => {
      const at = clock.now() - KNOWLEDGE_REVIEW_AGE;
      for (let i = 0; i < 20; i++) {
        const item: Row<"knowledge_items"> = {
          id: id<"knowledge">().parse(clock.newId()),
          kind: "finding",
          from_internet: 1,
          project_id: run.project,
          state: "in_use",
          version: 1,
          created_at: at,
        };
        tx.table("knowledge_items").add(item);
        addVersion(tx, clock, item, note, who.actor);
        recordKnowledgeUse(tx, clock, row, item, "given");
        const nextRun = { ...run, id: id<"run">().parse(clock.newId()) };
        const nextAttempt = { ...attempt, id: id<"attempt">().parse(clock.newId()) };
        const nextRow = { ...row, run: nextRun.id, attempt: nextAttempt.id };
        tx.table("runs").add(nextRun);
        recordKnowledgeUse(tx, clock, nextRow, item, "given");
        const request = { ...feedbackRequest, args: { ...feedbackRequest.args, entry: item.id } };
        expect(knowledgeCall(tx, clock, request, row, run, attempt, () => false).sent).toBe(true);
        expect(
          knowledgeCall(tx, clock, request, nextRow, nextRun, nextAttempt, () => false).sent,
        ).toBe(true);
      }
      const response = knowledgeCall(
        tx,
        clock,
        {
          id: "d".repeat(64),
          tool: "remember",
          args: {
            title: "Build cleanup",
            applies_when: "When a build is interrupted.",
            body: "Remove the temporary report before retrying.",
          },
        },
        row,
        run,
        attempt,
        () => false,
      );
      expect(response.sent).toBe(true);
    });
    expect((await inbox()).filter(({ proposal }) => proposal?.action === "confirm")).toHaveLength(
      20,
    );
    expect((await inbox()).filter(({ proposal }) => proposal?.action === "feedback")).toHaveLength(
      20,
    );
  } finally {
    lines.close();
    store.close();
  }
});
