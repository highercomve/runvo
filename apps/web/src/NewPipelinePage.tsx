import type { ExampleNeed, PipelineExample } from "@runvo/api";
import type { Client } from "@runvo/client";
import type { ProjectId } from "@runvo/core";
import { Link } from "@tanstack/react-router";
import { PageShell, ProblemsList, ProjectName } from "./components";
import { useWatch, useWatched } from "./useScreen";

const setup = {
  agent: { to: "/agents", text: "Sign in to one" },
  connection: { to: "/connections-and-secrets", text: "Add a connection" },
  secret: { to: "/connections-and-secrets", text: "Add the secret" },
  tool: { to: "/agents/tools", text: "Set up a tool login" },
} as const;

function requirement({ kind, name }: ExampleNeed, offer: PipelineExample["offer"]) {
  switch (kind) {
    case "agent":
      return "an agent";
    case "connection":
      return `a ${name} connection${offer === "pull_request" ? " for triggers" : ""}`;
    case "secret":
      return `the ${name} secret`;
    case "repository":
      return "your repository on this project’s trusted list";
    case "tool":
      return `a default ${name} tool login for this project`;
  }
}

export function NewPipelinePage({
  client,
  project,
  selected,
  onHome,
  onBack,
  onChoose,
  editor,
}: {
  client: Client;
  project: ProjectId;
  selected?: string;
  onHome: () => void;
  onBack: () => void;
  onChoose: (name: string) => void;
  editor: (example: PipelineExample) => React.ReactNode;
}) {
  const examples = useWatch(
    () => client.watch("pipeline.examples", { project }),
    [client, project],
  );
  const offline = useWatched(client.live.state) !== "connected";
  const entries = examples.is === "ready" ? examples.value : [];
  const copy = entries.find(({ name }) => name === selected);
  if (copy) return editor(copy);

  return (
    <PageShell
      wide
      onHome={onHome}
      offline={offline}
      breadcrumbs={
        <>
          <span>/</span>
          <button type="button" onClick={onBack} className="cursor-pointer hover:underline">
            <ProjectName client={client} id={project} />
          </button>
        </>
      }
    >
      <div className="space-y-5">
        <h1 className="text-xl font-bold">New pipeline</h1>
        <button
          type="button"
          className="btn btn-primary min-h-[44px]"
          onClick={() => onChoose("empty")}
        >
          Empty pipeline
        </button>
        {examples.is === "loading" ? <p role="status">Loading examples…</p> : null}
        {examples.is === "failed" ? (
          <ProblemsList problems={examples.problems} title="Could not load examples" />
        ) : null}
        {selected && examples.is === "ready" ? (
          <p role="status">This example is unavailable. Choose another pipeline.</p>
        ) : null}
        {[...new Set(entries.map(({ group }) => group))].map((group) => (
          <section key={group} className="space-y-2" aria-label={group}>
            <h2 className="text-base font-bold">{group}</h2>
            <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {entries
                .filter((item) => item.group === group)
                .map(({ name, about, needs, offer }) => (
                  <li className="card p-4 space-y-2 min-w-0" key={name}>
                    <button
                      type="button"
                      className="btn min-h-[44px] text-left whitespace-normal max-w-full"
                      onClick={() => onChoose(name)}
                    >
                      {name}
                    </button>
                    <p className="text-sm">{about}</p>
                    {needs.length ? (
                      <ul className="space-y-1 text-xs" style={{ color: "var(--muted)" }}>
                        {needs.map((need) => (
                          <li key={need.kind + need.name}>
                            Needs {requirement(need, offer)}.
                            {need.kind === "repository" ? (
                              <>
                                {" "}
                                <Link
                                  to="/projects/$projectId"
                                  params={{ projectId: project }}
                                  hash="trusted-repos"
                                  className="underline"
                                >
                                  Add your repository
                                </Link>
                              </>
                            ) : need.missing ? (
                              <>
                                {" "}
                                <Link to={setup[need.kind].to} className="underline">
                                  {setup[need.kind].text}
                                </Link>
                              </>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-xs" style={{ color: "var(--muted)" }}>
                        No setup needed.
                      </p>
                    )}
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
    </PageShell>
  );
}
