import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import type { Device } from "@runvo/screens";
import { createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import { BrandLogo } from "./components";
import { HomePage } from "./HomePage";
import { PipelinePage } from "./PipelinePage";
import { ProjectPage } from "./ProjectPage";
import { RunPage } from "./RunPage";
import { SignInPage } from "./SignInPage";
import { useWatch, useWatched } from "./useScreen";

function buildRouter(client: Client, device: Device) {
  const rootRoute = createRootRoute({ component: Outlet });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: function HomeRoute() {
      const navigate = useNavigate();
      return <HomePage client={client} device={device} onOpenProject={(id) => void navigate({ to: "/projects/$projectId", params: { projectId: id } })} />;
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
          onHome={() => void navigate({ to: "/" })}
          onNewPipeline={() => void navigate({ to: "/projects/$projectId/pipelines/new", params: { projectId } })}
          onOpenPipeline={(id) => void navigate({ to: "/projects/$projectId/pipelines/$pipelineId", params: { projectId, pipelineId: id } })}
          onOpenRun={(id) => void navigate({ to: "/runs/$runId", params: { runId: id } })}
        />
      );
    },
  });

  const newPipelineRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/pipelines/new",
    component: function NewPipelineRoute() {
      const navigate = useNavigate();
      const { projectId } = newPipelineRoute.useParams();
      return (
        <PipelinePage
          client={client}
          device={device}
          projectId={projectId as c.ProjectId}
          onHome={() => void navigate({ to: "/" })}
          onBackToProject={() => void navigate({ to: "/projects/$projectId", params: { projectId } })}
          onSaved={(id) => void navigate({ to: "/projects/$projectId/pipelines/$pipelineId", params: { projectId, pipelineId: id } })}
          onStartedRun={(id) => void navigate({ to: "/runs/$runId", params: { runId: id } })}
        />
      );
    },
  });

  const pipelineRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId/pipelines/$pipelineId",
    component: function PipelineRoute() {
      const navigate = useNavigate();
      const { projectId, pipelineId } = pipelineRoute.useParams();
      return (
        <PipelinePage
          client={client}
          device={device}
          projectId={projectId as c.ProjectId}
          pipelineId={pipelineId as c.PipelineId}
          onHome={() => void navigate({ to: "/" })}
          onBackToProject={() => void navigate({ to: "/projects/$projectId", params: { projectId } })}
          onSaved={() => {}}
          onStartedRun={(id) => void navigate({ to: "/runs/$runId", params: { runId: id } })}
        />
      );
    },
  });

  const runRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/runs/$runId",
    component: function RunRoute() {
      const navigate = useNavigate();
      const { runId } = runRoute.useParams();
      return <RunPage client={client} device={device} runId={runId as c.RunId} onHome={() => void navigate({ to: "/" })} />;
    },
  });

  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, projectRoute, newPipelineRoute, pipelineRoute, runRoute]),
  });
}

export function App({ client, device }: { client: Client; device: Device }) {
  const sessionState = useWatched(client.session.state);
  const status = useWatch(() => client.watch("system.status", {}), [client]);
  const router = useMemo(() => buildRouter(client, device), [client, device]);

  if (sessionState === "unknown") {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center gap-3 p-4">
        <BrandLogo height={30} />
        <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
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
          <h1 className="text-lg font-bold m-0">Update needed</h1>
          <p className="text-sm m-0" style={{ color: "var(--muted)" }}>
            This page does not match the server version. Reload or update the app.
          </p>
        </div>
      </main>
    );
  }

  if (sessionState === "signed_out") {
    const needsSetUp = status.is === "ready" && status.value.needsSetUp;
    return <SignInPage client={client} needsSetUp={needsSetUp} />;
  }

  return <RouterProvider router={router} />;
}
