import type * as c from "@runvo/core";
import { box } from "./box";
import type { HomeScreen, OpenScreen } from "./interfaces";

export const openHome: OpenScreen<null, HomeScreen> = (client) => {
  const projectsView = client.watch("project.list", {});
  const statusView = client.watch("system.status", {});
  let liveAsks: number | undefined;
  let problems: c.Problem[] = [];
  let closed = false;

  const readState = () => {
    const projects = projectsView.now();
    const status = statusView.now();
    const openAsks = liveAsks ?? (projects.is === "ready" ? projects.value.reduce((sum, p) => sum + p.asks, 0) : 0);
    const paused = status.is === "ready" && status.value.paused ? (status.value.paused.note ?? "Paused") : undefined;
    const locked = status.is === "ready" ? status.value.locked : undefined;
    return {
      projects,
      openAsks,
      ...(paused !== undefined && { paused }),
      ...(locked !== undefined && { locked }),
      statusProblems: status.is === "ready" ? status.value.problems : [],
      connection: client.live.state.now(),
      problems,
    };
  };

  const state = box(readState());
  const update = () => {
    if (!closed) state.set(readState());
  };

  const stopProjects = projectsView.changed(update);
  const stopStatus = statusView.changed(update);
  const stopConnection = client.live.state.changed(update);
  const stopLive = client.live.follow(["overview"], (event) => {
    if (event.is === "asks") {
      liveAsks = event.open;
      update();
    }
  });

  return {
    now: state.now,
    changed: state.changed,
    async pause(on, project) {
      problems = [];
      update();
      const result = await client.call("system.pause", { on, ...(project && { project }) });
      if (!result.ok) {
        problems = result.problems;
        update();
      }
    },
    async stopEverything() {
      problems = [];
      update();
      const result = await client.call("system.stop_everything", {});
      if (!result.ok) {
        problems = result.problems;
        update();
      }
    },
    close() {
      closed = true;
      stopProjects();
      stopStatus();
      stopConnection();
      stopLive();
      projectsView.close();
      statusView.close();
    },
  };
};
