import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { id, pipelineText, type RunId, type ScriptStep } from "@runvo/core";
import { realClock as clock } from "../../apps/server/src/clock";
import { connectRunner } from "../../packages/backend/src";
import { makeServices } from "../../packages/services/src";
import { addOwner, request, who } from "../../packages/services/src/runs/world.test";
import { fakeFiles, fakeLogs, fakeStore, fakeVault } from "../fakes/src";
import { docker, HELPER, Lab, until, value } from "./lab";

const repository = "team/repo";
const alice = { id: 5, login: "alice", type: "User" };
const issue = { id: 8, number: 1, node_id: "I_8", user: alice, title: "Outside build", body: null };

function provider() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch({ url }) {
      switch (new URL(url).pathname) {
        case "/api/v3/repos/team/repo":
          return Response.json({ id: 7 });
        case "/api/v3/user":
          return Response.json({ ...alice, id: 9 });
        case "/api/v3/repos/team/repo/collaborators/alice/permission":
          return Response.json({ user: alice, permission: "read" });
        case "/api/graphql":
          return Response.json({
            data: {
              subject: {
                ...issue,
                body: "",
                author: { databaseId: alice.id, login: alice.login, __typename: "User" },
                lastEditedAt: null,
                timelineItems: { nodes: [] },
              },
            },
          });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
}

test.skipIf(process.env.RUNVO_DOCKER !== "1")(
  "the worker runs an approved outside script in Docker without secrets, logins, shared reuse or extra hosts",
  async () => {
    let ghImage: string | undefined;
    const lab = new (class extends Lab {
      override get env() {
        return {
          ...super.env,
          RUNVO_OUTSIDE_ADDRESSES: "",
          RUNVO_DOCKER_SOCKET: join(this.root, "front.sock"),
          ...(ghImage && {
            RUNVO_TOOL_GH_IMAGE: ghImage,
            RUNVO_TOOL_LOGINS_FOLDER: join(this.root, "tool-logins"),
          }),
        };
      }
    })("outside");
    const door = lab.terminalDoor();
    const upstream = provider();
    const toolTag = `runvo-outside-gh:${lab.installation}`;
    let madeTool = false;
    try {
      await new Promise<void>((done) => door.server.listen(lab.env.RUNVO_DOCKER_SOCKET, done));
      await lab.prepare();
      const build = join(lab.root, "tool");
      mkdirSync(build);
      writeFileSync(join(build, "Dockerfile"), `FROM ${HELPER}\nCOPY --chmod=755 gh /tools/gh\n`);
      writeFileSync(
        join(build, "gh"),
        '#!/bin/sh\nset -eu\nif [ "$1" = auth ]; then echo "{}" > "$GH_CONFIG_DIR/hosts.yml"; else test -r "$GH_CONFIG_DIR/hosts.yml"; printf "17\\tfixture-tool\\n"; fi\n',
      );
      await docker(
        "build",
        "--pull=false",
        "--network",
        "none",
        ...lab.labels,
        "-t",
        toolTag,
        build,
      );
      madeTool = true;
      ghImage = await docker("image", "inspect", "--format", "{{.Id}}", toolTag);
      const logins = join(lab.root, "tool-logins");
      mkdirSync(logins);
      await docker(
        "volume",
        "create",
        ...lab.labels,
        "--label",
        "runvo.volume=tool-logins",
        "--opt",
        "type=none",
        "--opt",
        "o=bind",
        "--opt",
        `device=${logins}`,
        `${lab.installation}-tool-logins`,
      );
      // A step with hosts needs the addresses of this computer. Here the reader sees only its own.
      lab.reply = (request, forward) => {
        const body =
          request.path.startsWith("/containers/create") && request.body
            ? JSON.parse(request.body)
            : undefined;
        if (body?.Labels?.["runvo-address-reader"] === "true") {
          body.HostConfig.NetworkMode = "none";
          request.body = JSON.stringify(body);
        }
        return forward();
      };
      await lab.runner();

      const runner = connectRunner(lab.socket);
      const login = id<"login">().parse(clock.newId());
      const { execution, folder } = value(
        await runner.auth_session({ tool: "gh", login, method: "device" }),
      );
      const signedIn = await until("fixture tool login", async () => {
        const facts = await runner.inspect(execution);
        return facts?.state === "over" || facts?.state === "never_started" ? facts : undefined;
      });
      expect(signedIn).toMatchObject({ state: "over", ending: { known: true, success: true } });
      await runner.use_login(login, folder);

      const store = fakeStore();
      const vault = fakeVault();
      const logs = fakeLogs();
      addOwner({ store });
      const launches = new Map<string, { reuse: boolean }>();
      const services = makeServices({
        store,
        clock,
        vault,
        logs,
        files: fakeFiles(),
        backend: {
          ...runner,
          launch(spec) {
            if (spec.kind === "script")
              launches.set(spec.execution, { reuse: spec.reuse !== undefined });
            return runner.launch(spec);
          },
        },
      });
      const project = value(
        await services.projects["project.save"](who, { name: "Isolation" }, request("project")),
      ).id;
      const secret = value(
        await services.connections["secret.save"](
          who,
          { project, name: "CI_SECRET", value: clock.secret() },
          request("secret"),
        ),
      );
      const connection = id<"secret">().parse(clock.newId());
      const address = upstream.url.origin;
      store.change((tx) => {
        tx.table("tool_logins").add({
          id: login,
          tool: "gh",
          name: "Probe",
          projects: [project],
          defaults: [project],
          enabled: true,
          revision: 1,
          folder,
          accountId: "17",
          account: "fixture-tool",
        });
        tx.table("connections").add({
          id: connection,
          kind: "github",
          name: "github",
          address,
          on: true,
          version: 1,
          old: [],
          sealed: vault.seal(clock.secret(), connection, 1),
          createdAt: clock.now(),
          createdBy: who.actor,
        });
      });

      const script = (id: string, run: string, extra: Partial<ScriptStep> = {}) => ({
        id,
        type: "script" as const,
        image: HELPER,
        run,
        resources: { memory: "64m" },
        ...extra,
      });
      const seed = script("seed", "touch /workspace/bun.lock");
      const reuse = script(
        "reuse",
        "test ! -e /workspace/cached-by-script\ntouch /workspace/cached-by-script",
        { network: ["example.com"], reuse: { files: ["bun.lock"] } },
      );
      const save = async (name: string, steps: ScriptStep[]) =>
        value(
          await services.pipelines["pipeline.save"](
            who,
            { project, yaml: pipelineText.write({ version: 1, name, steps }).yaml },
            request(name),
          ),
        ).id;
      const trusted = await save("Trusted control", [
        seed,
        reuse,
        script(
          "probe",
          'test -n "$CI_SECRET" && test -r "$GH_CONFIG_DIR/hosts.yml" && test -n "$https_proxy"',
          { secrets: ["CI_SECRET"], tools: ["gh"] },
        ),
      ]);
      const outside = await save("Outside isolation", [
        seed,
        reuse,
        script(
          "probe",
          'test -z "${CI_SECRET+x}" && test -z "${GH_TOKEN+x}" && test -z "${GH_CONFIG_DIR+x}" && test ! -e "$HOME/.config/gh/hosts.yml" && test -z "${https_proxy+x}"',
        ),
        script(
          "listed",
          `bash -ec 'proxy=\${https_proxy#http://}; exec 3<>"/dev/tcp/\${proxy%:*}/\${proxy##*:}"; printf "CONNECT example.org:443 HTTP/1.1\\r\\n\\r\\n" >&3; read -r -t 5 version code rest <&3; test "$code" = 403'`,
          { network: ["example.com"] },
        ),
      ]);
      const trigger = value(
        await services.triggers["trigger.save"](
          who,
          {
            pipeline: outside,
            kind: "github",
            on: true,
            settings: {
              name: "Outside issues",
              repository,
              connection: "github",
              filter: { kinds: ["issue"] },
              paths: {},
            },
          },
          request("trigger"),
        ),
      );
      const start = await services.triggers.repository(
        "github",
        trigger.id,
        { "x-github-event": "issues", "x-github-delivery": "1000000000000000001" },
        new TextEncoder().encode(
          JSON.stringify({
            action: "opened",
            sender: alice,
            repository: { id: 7, full_name: repository, html_url: `${address}/${repository}` },
            issue: { ...issue, html_url: `${address}/${repository}/issues/1` },
          }),
        ),
        () => true,
      );
      if (!start) throw new Error("Webhook was not accepted.");
      await services.triggers.dispatchGitHub(start);

      const findRun = (run: RunId) => store.read((tx) => tx.table("runs").get(run));
      const completed = (run: RunId) =>
        until("pipeline to finish", async () => {
          const row = findRun(run);
          if (row?.state === "failed" || row?.state === "interrupted")
            throw new Error(
              row.facts.attempts
                .map(({ step, state, reason }) => `${step}: ${state} ${reason ?? ""}`)
                .join("\n"),
            );
          return row?.state === "succeeded" ? row : undefined;
        });

      const cached = () =>
        store.read((tx) =>
          tx
            .table("generations")
            .find({ step: "reuse", state: "published" })
            .flatMap((row) => row.reuse ?? []),
        );
      // Exercise the worker's final credential attachment with references left on an execution
      // after preparation.
      const openLog = logs.create;
      logs.create = (execution) => {
        store.change((tx) => {
          const table = tx.table("executions");
          const row = table.get(execution);
          if (row?.step === "probe" && tx.table("runs").get(row.run)?.trust === "untrusted") {
            table.replace(row, {
              ...row,
              login: { id: login, folder },
              secretRefs: [{ id: secret.id, version: secret.version, as: "CI_SECRET" }],
            });
          }
        });
        return openLog(execution);
      };
      await services.runs.reconcile();
      const worker = services.runs.work();
      try {
        const control = async (name: string) => {
          const run = value(
            await services.starts["start.now"](
              who,
              { pipeline: trusted, inputs: {} },
              request(name),
            ),
          ).run;
          if (!run) throw new Error("The trusted control did not start.");
          await completed(run);
          return run;
        };
        const first = await control("seed trusted reuse");
        expect(cached()).toEqual([expect.objectContaining({ usedBy: [first] })]);
        const second = await control("verify trusted reuse");
        expect(cached()).toEqual([expect.objectContaining({ usedBy: [first, second] })]);

        const card = value(
          await services.triggers["trigger.text_review"](
            who,
            { id: start },
            request("read review"),
          ),
        );
        expect(card).toMatchObject({
          outside: true,
          hosts: { seed: [], reuse: ["example.com"], probe: [], listed: ["example.com"] },
        });
        if (!card.basis) throw new Error(card.reason);
        value(
          await services.triggers["trigger.decide_text"](
            who,
            { id: start, basis: card.basis },
            request("approve review"),
          ),
        );
        const run = store.read((tx) => tx.table("start_requests").get(start)?.run);
        if (!run) throw new Error("The outside event did not start.");
        expect((await completed(run)).trust).toBe("untrusted");
        expect(cached()).toEqual([expect.objectContaining({ usedBy: [first, second] })]);
        const outsideExecutions = store.read((tx) => tx.table("executions").find({ run }));
        for (const step of ["seed", "reuse", "probe", "listed"]) {
          expect(
            outsideExecutions.some(
              ({ id, step: name }) => name === step && lab.starts.includes(id),
            ),
          ).toBe(true);
        }
        for (const { id } of outsideExecutions) expect(launches.get(id)).toEqual({ reuse: false });
      } finally {
        await worker.stop();
      }
    } finally {
      door.close();
      upstream.stop(true);
      try {
        await lab.close();
      } finally {
        if (madeTool) await docker("image", "rm", toolTag);
      }
    }
  },
  180_000,
);
