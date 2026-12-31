import { keyPreparation, type PipelineExample } from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { id, knowledgeKind, memoryState, toolName } from "@runvo/core";
import { type Device, type KnowledgeFilters, scheduleAt } from "@runvo/screens";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  redirect,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AboutPage } from "./AboutPage";
import { AgentsPage } from "./AgentsPage";
import { BackupsPage } from "./BackupsPage";
import { ChatPage } from "./ChatPage";
import {
  BrandLogo,
  browserTimers,
  PageShell,
  PauseContext,
  ProblemsList,
  SetupReturnContext,
} from "./components";
import { EditorPage, type EditorPageProps } from "./EditorPage";
import { GoLivePage } from "./GoLivePage";
import { HomePage } from "./HomePage";
import { IdeasPage } from "./IdeasPage";
import { InboxPage } from "./InboxPage";
import { KeysPage } from "./KeysPage";
import { LearningPage } from "./Learning";
import { MemoriesPage } from "./MemoriesPage";
import { NewPipelinePage } from "./NewPipelinePage";
import { NotificationsPage } from "./NotificationsPage";
import { PipelinePage } from "./PipelinePage";
import { ProjectPage } from "./ProjectPage";
import { ProjectSetupPage } from "./ProjectSetupPage";
import { RecoveryPage } from "./RecoveryPage";
import { RunPage } from "./RunPage";
import { SavedAgentPage, SavedAgentsPage } from "./SavedAgentsPage";
import { SecretsPage } from "./SecretsPage";
import { SignInPage } from "./SignInPage";
import { SkillsPage } from "./SkillsPage";
import { TerminalSignInPage } from "./TerminalSignInPage";
import { ToolsPage } from "./ToolsPage";
import { useWatch, useWatched } from "./useScreen";

function knowledgeFilters(search: Record<string, unknown>): KnowledgeFilters {
  const state = memoryState.safeParse(search.state).data;
  const field = (value: unknown) =>
    typeof value === "string" ? value.trim().slice(0, 500) || undefined : undefined;
  return {
    words: field(search.words),
    kind: knowledgeKind.safeParse(search.kind).data,
    topic: field(search.topic),
    state: state === "suggested" ? undefined : state,
    next: field(search.next),
    unused: search.unused === true ? true : undefined,
  };
}

function SavedAgentRoute({ client, name }: { client: Client; name?: string }) {
  const navigate = useNavigate();
  return (
    <SavedAgentPage
      key={name ?? ""}
      client={client}
      {...(name && { name })}
      onHome={() => void navigate({ to: "/" })}
      onBack={() => void navigate({ to: "/agents/saved" })}
      onSaved={(saved) => {
        if (!name) void navigate({ to: "/agents/saved/view/$name", params: { name: saved } });
      }}
      onPipeline={(projectId, pipelineId) =>
        void navigate({
          to: "/projects/$projectId/pipelines/$pipelineId",
          params: { projectId, pipelineId },
        })
      }
    />
  );
}

function ProposalEditor({ proposalId, ...props }: EditorPageProps & { proposalId?: c.ProposalId }) {
  const { client, onHome, projectId, pipelineId } = props;
  const proposal = useWatch(
    () => (proposalId ? client.watch("pipeline.proposal", { id: proposalId }) : undefined),
    [client, proposalId],
  );
  if (!proposalId) return <EditorPage {...props} />;
  if (
    proposal.is === "ready" &&
    "yaml" in proposal.value &&
    proposal.value.project === projectId &&
    proposal.value.pipeline === pipelineId
  )
    return <EditorPage {...props} proposal={proposal.value} />;
  return (
    <PageShell onHome={onHome}>
      {proposal.is === "loading" ? (
        <p>Loading the proposal…</p>
      ) : proposal.is === "failed" ? (
        <ProblemsList problems={proposal.problems} />
      ) : (
        <p>This proposal is unavailable here.</p>
      )}
    </PageShell>
  );
}

const proposalSearch = (search: Record<string, unknown>) => ({
  proposal: id<"proposal">().safeParse(search.proposal).data,
});

function useSetupReturn() {
  const search = useLocation({ select: (location) => location.searchStr });
  return id<"project">().safeParse(new URLSearchParams(search).get("setupProject")).data;
}

function SetupOutlet() {
  return (
    <SetupReturnContext.Provider value={useSetupReturn()}>
      <Outlet />
    </SetupReturnContext.Provider>
  );
}

function buildRouter(client: Client, device: Device) {
  const savedNotes = new Map<c.PipelineId, string>();
  const rootRoute = createRootRoute({ component: SetupOutlet });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: function HomeRoute() {
      const navigate = useNavigate();
      return (
        <HomePage
          client={client}
          device={device}
          onSetupProject={(id) =>
            void navigate({ to: "/projects/$projectId/setup", params: { projectId: id } })
          }
          onOpenProject={(id) =>
            void navigate({ to: "/projects/$projectId", params: { projectId: id } })
          }
          onOpenRun={(id, step) =>
            void navigate({
              to: "/runs/$runId",
              params: { runId: id },
              search: step ? { step } : {},
            })
          }
          onOpenKeys={() => void navigate({ to: "/keys" })}
          onOpenSecrets={() => void navigate({ to: "/connections-and-secrets" })}
          onOpenRecovery={() => void navigate({ to: "/recovery-key" })}
          onOpenNotifications={() => void navigate({ to: "/notifications" })}
        />
      );
    },
  });

  const keysRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/keys",
    validateSearch: (search: Record<string, unknown>) => ({
      draft: keyPreparation.safeParse(search.draft).data,
      revoke: typeof search.revoke === "string" ? search.revoke : undefined,
    }),
    component: function KeysRoute() {
      const navigate = useNavigate();
      const { draft, revoke } = keysRoute.useSearch();
      return (
        <KeysPage
          client={client}
          prepare={draft}
          revoke={revoke}
          onHome={() => void navigate({ to: "/" })}
        />
      );
    },
  });
  const secretsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/connections-and-secrets",
    validateSearch: (search: Record<string, unknown>) => ({
      name: typeof search.name === "string" ? search.name : "",
      project: typeof search.project === "string" ? search.project : "",
      connectionName: typeof search.connectionName === "string" ? search.connectionName : undefined,
      connection: typeof search.connection === "string" ? search.connection : undefined,
      kind: search.kind === "github" || search.kind === "gitlab" ? search.kind : undefined,
      deleteSecret: typeof search.deleteSecret === "string" ? search.deleteSecret : undefined,
      deleteConnection:
        typeof search.deleteConnection === "string" ? search.deleteConnection : undefined,
    }),
    component: function SecretsRoute() {
      const navigate = useNavigate();
      return (
        <SecretsPage
          client={client}
          prepare={secretsRoute.useSearch()}
          onHome={() => void navigate({ to: "/" })}
        />
      );
    },
  });
  const recoveryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/recovery-key",
    component: function RecoveryRoute() {
      const navigate = useNavigate();
      return <RecoveryPage client={client} onHome={() => void navigate({ to: "/" })} />;
    },
  });

  const backupsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/backups",
    component: function BackupsRoute() {
      const navigate = useNavigate();
      return <BackupsPage client={client} onHome={() => void navigate({ to: "/" })} />;
    },
  });

  const aboutRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/about",
    component: function AboutRoute() {
      const navigate = useNavigate();
      return (
        <AboutPage client={client} device={device} onHome={() => void navigate({ to: "/" })} />
      );
    },
  });

  const goLiveRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/go-live",
    component: function GoLiveRoute() {
      const navigate = useNavigate();
      return <GoLivePage client={client} onHome={() => void navigate({ to: "/" })} />;
    },
  });

  const notificationsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/notifications",
    component: function NotificationsRoute() {
      const navigate = useNavigate();
      return (
        <NotificationsPage
          client={client}
          device={device}
          onHome={() => void navigate({ to: "/" })}
        />
      );
    },
  });

  const inboxRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/inbox",
    validateSearch(search): {
      ask?: c.AskId;
      group?: c.AskId;
      proposal?: c.ProposalId;
      event?: string;
    } {
      const parsed = id<"ask">().safeParse(search.ask);
      const group = id<"ask">().safeParse(search.group);
      return {
        ...proposalSearch(search),
        ...(typeof search.event === "string" && { event: search.event }),
        ...(parsed.success && { ask: parsed.data }),
        ...(group.success && { group: group.data }),
      };
    },
    component: function InboxRoute() {
      const navigate = useNavigate();
      return (
        <InboxPage
          client={client}
          device={device}
          onHome={() => void navigate({ to: "/" })}
          onOpenRun={(id, step) =>
            void navigate({
              to: "/runs/$runId",
              params: { runId: id },
              search: step ? { step } : {},
            })
          }
          onOpenAgents={() => void navigate({ to: "/agents" })}
          onOpenTools={() => void navigate({ to: "/agents/tools" })}
          focus={inboxRoute.useSearch().ask}
          group={inboxRoute.useSearch().group}
          proposal={inboxRoute.useSearch().proposal}
          event={inboxRoute.useSearch().event}
        />
      );
    },
  });

  const chatRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/chat",
    validateSearch: (search: Record<string, unknown>) => ({
      conversation: id<"conversation">().safeParse(search.conversation).data,
    }),
    component: function ChatRoute() {
      const navigate = useNavigate();
      const { conversation } = chatRoute.useSearch();
      const router = useRouter();
      const appLink = useCallback(
        (path: string) => {
          const [, params, route] = router.getMatchedRoutes(path);
          return !!route && !Object.hasOwn(params, "**");
        },
        [router],
      );
      const openRun = useCallback(
        (id: c.RunId) => void navigate({ to: "/runs/$runId", params: { runId: id } }),
        [navigate],
      );
      return (
        <ChatPage
          key={conversation ?? ""}
          client={client}
          id={conversation}
          appLink={appLink}
          onHome={() => void navigate({ to: "/" })}
          onRun={openRun}
          onOpen={(next) => void navigate({ to: "/chat", search: { conversation: next } })}
        />
      );
    },
  });

  const agentsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents",
    component: function AgentsRoute() {
      const navigate = useNavigate();
      return (
        <AgentsPage
          client={client}
          onHome={() => void navigate({ to: "/" })}
          onOpenMemories={() => void navigate({ to: "/agents/knowledge" })}
          onOpenTools={() => void navigate({ to: "/agents/tools" })}
          onOpenSkills={() => void navigate({ to: "/agents/skills" })}
          onOpenSavedAgents={() => void navigate({ to: "/agents/saved" })}
          onOpenTerminal={(terminalId) =>
            void navigate({ to: "/agents/sign-in/$terminalId", params: { terminalId } })
          }
        />
      );
    },
  });

  const savedAgentsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/saved",
    component: function SavedAgentsRoute() {
      const navigate = useNavigate();
      return (
        <SavedAgentsPage
          client={client}
          onHome={() => void navigate({ to: "/" })}
          onBack={() => void navigate({ to: "/agents" })}
          onNew={() => void navigate({ to: "/agents/saved/new" })}
          onOpen={(name) => void navigate({ to: "/agents/saved/view/$name", params: { name } })}
        />
      );
    },
  });
  const newSavedAgentRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/saved/new",
    component: () => <SavedAgentRoute client={client} />,
  });
  const savedAgentRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/saved/view/$name",
    component: () => <SavedAgentRoute client={client} name={savedAgentRoute.useParams().name} />,
  });

  const toolsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/tools",
    validateSearch: (search: Record<string, unknown>) => ({
      tool: toolName.safeParse(search.tool).data,
      ticket: id<"execution">().safeParse(search.ticket).data,
    }),
    component: function ToolsRoute() {
      const navigate = useNavigate();
      const setupProject = useSetupReturn();
      const { tool, ticket } = toolsRoute.useSearch();
      return (
        <ToolsPage
          pending={tool && ticket ? { tool, ticket } : undefined}
          client={client}
          onHome={() => void navigate({ to: "/" })}
          onBack={() => void navigate({ to: "/agents" })}
          onOpenTerminal={(terminalId, tool) =>
            void navigate({
              to: "/agents/tools/sign-in/$terminalId",
              params: { terminalId },
              search: { tool, setupProject },
            })
          }
        />
      );
    },
  });
  const toolSignInRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/tools/sign-in/$terminalId",
    validateSearch: (search) => ({ tool: toolName.safeParse(search.tool).data ?? "gh" }),
    component: function ToolSignInRoute() {
      const navigate = useNavigate();
      const { terminalId } = toolSignInRoute.useParams();
      const { tool } = toolSignInRoute.useSearch();
      const setupProject = useSetupReturn();
      return (
        <TerminalSignInPage
          client={client}
          terminalId={terminalId}
          tool={tool}
          onHome={() => void navigate({ to: "/" })}
          onBack={() => void navigate({ to: "/agents/tools", search: { setupProject } })}
        />
      );
    },
  });

  const skillsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/skills",
    component: function SkillsRoute() {
      const navigate = useNavigate();
      return (
        <SkillsPage
          client={client}
          onHome={() => void navigate({ to: "/" })}
          onBack={() => void navigate({ to: "/agents" })}
        />
      );
    },
  });

  const knowledgeSearch = (search: Record<string, unknown>) => ({
    ...knowledgeFilters(search),
    item: id<"knowledge">().safeParse(search.item).data,
    version: typeof search.version === "number" ? search.version : undefined,
  });

  const globalKnowledgeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/knowledge",
    validateSearch: knowledgeSearch,
    component: function GlobalKnowledgeRoute() {
      const navigate = globalKnowledgeRoute.useNavigate();
      return (
        <MemoriesPage
          client={client}
          item={globalKnowledgeRoute.useSearch().item}
          version={globalKnowledgeRoute.useSearch().version}
          filters={globalKnowledgeRoute.useSearch()}
          onIdeas={() => void navigate({ to: "/agents/ideas" })}
          onFilters={(search) => void navigate({ search })}
          onHome={() => void navigate({ to: "/" })}
          onBack={() => void navigate({ to: "/agents" })}
          onRun={(runId) => void navigate({ to: "/runs/$runId", params: { runId } })}
        />
      );
    },
  });

  const projectKnowledgeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/knowledge",
    validateSearch: knowledgeSearch,
    component: function ProjectKnowledgeRoute() {
      const navigate = projectKnowledgeRoute.useNavigate();
      const { projectId } = projectKnowledgeRoute.useParams();
      return (
        <MemoriesPage
          key={projectId}
          client={client}
          project={id<"project">().parse(projectId)}
          item={projectKnowledgeRoute.useSearch().item}
          version={projectKnowledgeRoute.useSearch().version}
          filters={projectKnowledgeRoute.useSearch()}
          onLearningLog={(execution) =>
            void navigate({
              to: "/projects/$projectId/knowledge/learning/$execution",
              params: { projectId, execution },
            })
          }
          onIdeas={() => void navigate({ to: "/projects/$projectId/ideas", params: { projectId } })}
          onFilters={(search) => void navigate({ search })}
          onHome={() => void navigate({ to: "/" })}
          onBack={() => void navigate({ to: "/projects/$projectId", params: { projectId } })}
          onRun={(runId) => void navigate({ to: "/runs/$runId", params: { runId } })}
        />
      );
    },
  });

  const learningRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/knowledge/learning/$execution",
    component: function LearningRoute() {
      const navigate = learningRoute.useNavigate();
      const { projectId, execution } = learningRoute.useParams();
      return (
        <LearningPage
          client={client}
          project={id<"project">().parse(projectId)}
          execution={id<"execution">().parse(execution)}
          onBack={() =>
            void navigate({ to: "/projects/$projectId/knowledge", params: { projectId } })
          }
          onHome={() => void navigate({ to: "/" })}
        />
      );
    },
  });

  const ideaSearch = (search: Record<string, unknown>) => ({
    idea: id<"knowledge">().safeParse(search.idea).data,
  });
  const globalIdeasRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/ideas",
    validateSearch: ideaSearch,
    component: function GlobalIdeasRoute() {
      const navigate = globalIdeasRoute.useNavigate();
      return (
        <IdeasPage
          client={client}
          project={null}
          picked={globalIdeasRoute.useSearch().idea}
          show={(idea) => void navigate({ search: { idea } })}
          onKnowledge={() => void navigate({ to: "/agents/knowledge" })}
          onHome={() => void navigate({ to: "/" })}
          onRun={(runId) => void navigate({ to: "/runs/$runId", params: { runId } })}
        />
      );
    },
  });
  const projectIdeasRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/ideas",
    validateSearch: ideaSearch,
    component: function ProjectIdeasRoute() {
      const navigate = projectIdeasRoute.useNavigate();
      const { projectId } = projectIdeasRoute.useParams();
      return (
        <IdeasPage
          key={projectId}
          client={client}
          project={id<"project">().parse(projectId)}
          picked={projectIdeasRoute.useSearch().idea}
          show={(idea) => void navigate({ search: { idea } })}
          onKnowledge={() =>
            void navigate({ to: "/projects/$projectId/knowledge", params: { projectId } })
          }
          onHome={() => void navigate({ to: "/" })}
          onRun={(runId) => void navigate({ to: "/runs/$runId", params: { runId } })}
        />
      );
    },
  });

  const globalMemoriesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/memories",
    validateSearch: knowledgeFilters,
    beforeLoad: ({ search }) => {
      throw redirect({ to: "/agents/knowledge", search, replace: true });
    },
  });
  const projectMemoriesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/memories",
    validateSearch: knowledgeFilters,
    beforeLoad: ({ params, search }) => {
      throw redirect({ to: "/projects/$projectId/knowledge", params, search, replace: true });
    },
  });

  const terminalSignInRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/agents/sign-in/$terminalId",
    component: function TerminalSignInRoute() {
      const navigate = useNavigate();
      const { terminalId } = terminalSignInRoute.useParams();
      return (
        <TerminalSignInPage
          client={client}
          terminalId={terminalId}
          onHome={() => void navigate({ to: "/" })}
          onBack={() => void navigate({ to: "/agents" })}
        />
      );
    },
  });

  const projectRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId",
    component: function ProjectRoute() {
      const navigate = useNavigate();
      const { projectId } = projectRoute.useParams();
      const pid = projectId as c.ProjectId;
      return (
        <ProjectPage
          client={client}
          projectId={pid}
          onOpenMemories={() =>
            void navigate({ to: "/projects/$projectId/knowledge", params: { projectId } })
          }
          onHome={() => void navigate({ to: "/" })}
          onNewPipeline={() =>
            void navigate({ to: "/projects/$projectId/pipelines/new", params: { projectId } })
          }
          onOpenPipeline={(id) =>
            void navigate({
              to: "/projects/$projectId/pipelines/$pipelineId",
              params: { projectId, pipelineId: id },
            })
          }
          onOpenRun={(id, step) =>
            void navigate({
              to: "/runs/$runId",
              params: { runId: id },
              search: step ? { step } : {},
            })
          }
        />
      );
    },
  });

  const projectSetupRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/setup",
    component: function ProjectSetupRoute() {
      const navigate = useNavigate();
      const { projectId } = projectSetupRoute.useParams();
      const project = id<"project">().safeParse(projectId);
      const onHome = () => void navigate({ to: "/" });
      if (!project.success)
        return (
          <PageShell onHome={onHome}>
            <p>There is no such project.</p>
          </PageShell>
        );
      return (
        <ProjectSetupPage
          key={projectId}
          client={client}
          device={device}
          project={project.data}
          onHome={onHome}
        />
      );
    },
  });

  const newPipelineRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/pipelines/new",
    validateSearch: (search: Record<string, unknown>) => ({
      ...proposalSearch(search),
      example: typeof search.example === "string" ? search.example : undefined,
    }),
    component: function NewPipelineRoute() {
      const navigate = useNavigate();
      const { projectId } = newPipelineRoute.useParams();
      const { proposal, example } = newPipelineRoute.useSearch();
      const onHome = () => void navigate({ to: "/" });
      const onBack = () => void navigate({ to: "/projects/$projectId", params: { projectId } });
      const onSaved = (id: c.PipelineId, offer?: PipelineExample["offer"]) => {
        savedNotes.set(id, "Saved.");
        void navigate({
          to: "/projects/$projectId/pipelines/$pipelineId",
          params: { projectId, pipelineId: id },
          search: { offer },
        });
      };
      const props = {
        client,
        device,
        projectId: projectId as c.ProjectId,
        onHome,
        onBackToProject: onBack,
        onOpenAgents: () => void navigate({ to: "/agents" }),
      };
      if (proposal || example === "empty")
        return <ProposalEditor {...props} proposalId={proposal} onSaved={onSaved} />;
      return (
        <NewPipelinePage
          key={projectId}
          client={client}
          project={props.projectId}
          {...(example && { selected: example })}
          onHome={onHome}
          onBack={onBack}
          onChoose={(name) =>
            void navigate({
              to: "/projects/$projectId/pipelines/new",
              params: { projectId },
              search: { proposal: undefined, example: name },
            })
          }
          editor={(copy) => (
            <EditorPage
              key={copy.name}
              {...props}
              example={copy}
              onSaved={(id) => onSaved(id, copy.offer)}
              onBack={() =>
                void navigate({
                  to: "/projects/$projectId/pipelines/new",
                  params: { projectId },
                  search: { proposal: undefined, example: undefined },
                })
              }
            />
          )}
        />
      );
    },
  });

  const editPipelineRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/pipelines/$pipelineId/edit",
    validateSearch: proposalSearch,
    component: function EditPipelineRoute() {
      const navigate = useNavigate();
      const { projectId, pipelineId } = editPipelineRoute.useParams();
      return (
        <ProposalEditor
          proposalId={editPipelineRoute.useSearch().proposal}
          client={client}
          device={device}
          projectId={projectId as c.ProjectId}
          pipelineId={pipelineId as c.PipelineId}
          onHome={() => void navigate({ to: "/" })}
          onBackToProject={() =>
            void navigate({
              to: "/projects/$projectId/pipelines/$pipelineId",
              params: { projectId, pipelineId },
            })
          }
          onSaved={(id) => {
            savedNotes.set(id, "Saved.");
            void navigate({
              to: "/projects/$projectId/pipelines/$pipelineId",
              params: { projectId, pipelineId: id },
            });
          }}
          onOpenAgents={() => void navigate({ to: "/agents" })}
        />
      );
    },
  });

  const copyPipelineRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/pipelines/$pipelineId/copy",
    component: function CopyPipelineRoute() {
      const navigate = useNavigate();
      const { projectId, pipelineId } = copyPipelineRoute.useParams();
      return (
        <EditorPage
          client={client}
          device={device}
          projectId={projectId as c.ProjectId}
          copyId={pipelineId as c.PipelineId}
          onHome={() => void navigate({ to: "/" })}
          onBackToProject={() =>
            void navigate({
              to: "/projects/$projectId/pipelines/$pipelineId",
              params: { projectId, pipelineId },
            })
          }
          onSaved={(id) => {
            savedNotes.set(id, "Saved copy.");
            void navigate({
              to: "/projects/$projectId/pipelines/$pipelineId",
              params: { projectId, pipelineId: id },
            });
          }}
          onOpenAgents={() => void navigate({ to: "/agents" })}
        />
      );
    },
  });

  const pipelineRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/pipelines/$pipelineId",
    validateSearch: (search: Record<string, unknown>): { offer?: PipelineExample["offer"] } =>
      search.offer === "weekly" || search.offer === "pull_request" ? { offer: search.offer } : {},
    component: function PipelineRoute() {
      const navigate = useNavigate();
      const { projectId, pipelineId } = pipelineRoute.useParams();
      const pid = pipelineId as c.PipelineId;
      const [initialSavedNote] = useState(() => {
        const note = savedNotes.get(pid);
        savedNotes.delete(pid);
        return note;
      });
      return (
        <PipelinePage
          key={pipelineId}
          client={client}
          device={device}
          projectId={projectId as c.ProjectId}
          pipelineId={pid}
          initialSavedNote={initialSavedNote}
          exampleOffer={pipelineRoute.useSearch().offer}
          onHome={() => void navigate({ to: "/" })}
          onBackToProject={() =>
            void navigate({ to: "/projects/$projectId", params: { projectId } })
          }
          onEdit={() =>
            void navigate({
              to: "/projects/$projectId/pipelines/$pipelineId/edit",
              params: { projectId, pipelineId },
            })
          }
          onCopy={() =>
            void navigate({
              to: "/projects/$projectId/pipelines/$pipelineId/copy",
              params: { projectId, pipelineId },
            })
          }
          onOpenTrustedRepos={() =>
            void navigate({
              to: "/projects/$projectId",
              params: { projectId },
              hash: "trusted-repos",
            })
          }
          onSaved={() => {}}
          onStartedRun={(id) => void navigate({ to: "/runs/$runId", params: { runId: id } })}
        />
      );
    },
  });

  const runRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/runs/$runId",
    validateSearch: (search): { step?: c.StepName } =>
      typeof search.step === "string" ? { step: search.step } : {},
    component: function RunRoute() {
      const navigate = useNavigate();
      const { runId } = runRoute.useParams();
      return (
        <RunPage
          key={runId}
          client={client}
          device={device}
          runId={runId as c.RunId}
          step={runRoute.useSearch().step}
          onReview={(event) => void navigate({ to: "/inbox", search: { event } })}
          onHome={() => void navigate({ to: "/" })}
          onOpenProject={(projectId) =>
            void navigate({ to: "/projects/$projectId", params: { projectId } })
          }
          onOpenPipeline={(projectId, pipelineId) =>
            void navigate({
              to: "/projects/$projectId/pipelines/$pipelineId",
              params: { projectId, pipelineId },
            })
          }
          onOpenIdea={({ id: idea, project: projectId }) => {
            if (projectId)
              void navigate({
                to: "/projects/$projectId/ideas",
                params: { projectId },
                search: { idea },
              });
            else void navigate({ to: "/agents/ideas", search: { idea } });
          }}
          onOpenRun={(id) => void navigate({ to: "/runs/$runId", params: { runId: id } })}
          onOpenAgents={() => void navigate({ to: "/agents" })}
          onOpenTools={() => void navigate({ to: "/agents/tools" })}
        />
      );
    },
  });

  return createRouter({
    routeTree: rootRoute.addChildren([
      indexRoute,
      keysRoute,
      secretsRoute,
      recoveryRoute,
      backupsRoute,
      aboutRoute,
      goLiveRoute,
      inboxRoute,
      chatRoute,
      notificationsRoute,
      agentsRoute,
      savedAgentsRoute,
      savedAgentRoute,
      newSavedAgentRoute,
      toolsRoute,
      toolSignInRoute,
      skillsRoute,
      globalMemoriesRoute,
      projectMemoriesRoute,
      globalKnowledgeRoute,
      projectKnowledgeRoute,
      learningRoute,
      globalIdeasRoute,
      projectIdeasRoute,
      terminalSignInRoute,
      projectRoute,
      projectSetupRoute,
      newPipelineRoute,
      editPipelineRoute,
      copyPipelineRoute,
      pipelineRoute,
      runRoute,
    ]),
  });
}

function SignedInApp({ client, device }: { client: Client; device: Device }) {
  const [refreshKey, setRefreshKey] = useState(0);
  const status = useWatch(() => client.watch("system.status", {}), [client, refreshKey]);
  const inbox = useWatch(() => client.watch("inbox.list", {}), [client]);
  const router = useMemo(() => buildRouter(client, device), [client, device]);
  const [pauseError, setPauseError] = useState<string | undefined>(undefined);
  const openChatCards = status.is === "ready" ? (status.value.openChatCards ?? 0) : 0;
  const openAsks =
    inbox.is === "ready"
      ? (inbox.value.openCount ?? inbox.value.items.length) +
        (inbox.value.textReviews?.length ?? 0) +
        (inbox.value.openSecretRequests ?? 0)
      : 0;
  const needsBackupZone = status.is === "ready" && status.value.backupTimeZoneNeeded === true;
  useEffect(() => {
    if (needsBackupZone)
      void client.call("system.backup_settings", {
        browserTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
  }, [client, needsBackupZone]);
  const rawPaused = status.is === "ready" ? status.value.paused : undefined;
  const pausedUntil = rawPaused?.until;
  const expired = pausedUntil !== undefined && Date.now() >= pausedUntil;
  const paused = rawPaused && !expired ? rawPaused : undefined;
  const stopping = status.is === "ready" ? status.value.stopping : undefined;
  const locked = status.is === "ready" ? status.value.locked : undefined;
  const standby = status.is === "ready" ? status.value.standby : undefined;
  const problems =
    status.is === "ready" ? status.value.problems.map((problem) => problem.text) : [];

  useEffect(() => {
    if (pausedUntil === undefined || expired) return;
    return scheduleAt(pausedUntil, () => setRefreshKey((k) => k + 1), browserTimers);
  }, [pausedUntil, expired]);

  const pauseValue = {
    ...(paused !== undefined && { paused }),
    ...(stopping !== undefined && { stopping }),
    ...(locked !== undefined && { locked }),
    ...(standby !== undefined && { standby }),
    onOpenGoLive: () => void router.navigate({ to: "/go-live" }),
    onOpenChat: () => void router.navigate({ to: "/chat", search: {} }),
    onOpenInbox: () => void router.navigate({ to: "/inbox" }),
    openAsks,
    openChatCards,
    onOpenAgents: () => void router.navigate({ to: "/agents" }),
    problems,
    ...(pauseError !== undefined && { pauseError }),
    onResume: () => {
      setPauseError(undefined);
      void client.call("system.pause", { on: false }).then((result) => {
        if (!result.ok) setPauseError(result.problems[0]?.text ?? "Could not go on.");
      });
    },
    onDismissPauseError: () => setPauseError(undefined),
  };

  return (
    <PauseContext.Provider value={pauseValue}>
      <RouterProvider router={router} />
    </PauseContext.Provider>
  );
}

export function App({ client, device }: { client: Client; device: Device }) {
  const sessionState = useWatched(client.session.state);
  const [needsSetUp, setNeedsSetUp] = useState(false);

  // Only check setup status with a one-shot call while signed out so /api/live is never opened before sign-in.
  useEffect(() => {
    if (sessionState !== "signed_out") return;
    let active = true;
    void client.call("system.status", {}).then((result) => {
      if (active && result.ok) setNeedsSetUp(result.value.needsSetUp);
    });
    return () => {
      active = false;
    };
  }, [client, sessionState]);

  if (sessionState === "unknown") {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center gap-3 p-4">
        <BrandLogo height={30} />
        <p className="text-sm" style={{ color: "var(--muted)" }}>
          Connecting...
        </p>
      </main>
    );
  }

  if (sessionState === "update_needed") {
    return (
      <main className="min-h-screen flex items-center justify-center p-4">
        <div className="card max-w-sm p-6 text-center space-y-2">
          <BrandLogo height={28} />
          <h1 className="text-lg font-bold">Update needed</h1>
          <p className="text-sm" style={{ color: "var(--muted)" }}>
            This page does not match the server version. Reload or update the app.
          </p>
        </div>
      </main>
    );
  }

  if (sessionState === "signed_out") {
    return <SignInPage client={client} needsSetUp={needsSetUp} />;
  }

  return <SignedInApp client={client} device={device} />;
}
