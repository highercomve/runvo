import type * as c from "@runvo/core";
import { box } from "./box";
import type { HomeScreen, OpenScreen } from "./interfaces";
import { scheduleAt, type TimerApi } from "./time";

export const openHome = (client: Parameters<OpenScreen<null, HomeScreen>>[0], _device: Parameters<OpenScreen<null, HomeScreen>>[1], _input: null, timers?: TimerApi): HomeScreen => {
  let projectsView = client.watch("project.list", {});
  let statusView = client.watch("system.status", {});
  let liveAsks: number | undefined;
  let problems: c.Problem[] = [];
  let closed = false;
  let cancelStatusTimer = () => {};
  let cancelProjectsTimer = () => {};
  let stopProjects = () => {};
  let stopStatus = () => {};

  const readState = () => {
    const projects = projectsView.now();
    const status = statusView.now();
    const now = timers ? timers.now() : Date.now();
    const openAsks = liveAsks ?? (projects.is === "ready" ? projects.value.reduce((sum, p) => sum + p.asks, 0) : 0);
    const runningCount = projects.is === "ready" ? projects.value.reduce((sum, p) => sum + p.running, 0) : 0;
    const rawPause = status.is === "ready" ? status.value.paused : undefined;
    const pauseInfo = rawPause && (rawPause.until === undefined || now < rawPause.until) ? rawPause : undefined;
    const paused = pauseInfo ? (pauseInfo.note ?? "Paused") : undefined;
    const stopping = status.is === "ready" ? status.value.stopping : undefined;
    const locked = status.is === "ready" ? status.value.locked : undefined;
    return {
      projects,
      openAsks,
      runningCount,
      ...(paused !== undefined && { paused }),
      ...(pauseInfo !== undefined && { pauseInfo }),
      ...(stopping !== undefined && { stopping }),
      ...(locked !== undefined && { locked }),
      statusProblems: status.is === "ready" ? status.value.problems : [],
      connection: client.live.state.now(),
      problems,
    };
  };

  const state = box(readState());

  const armTimers = () => {
    cancelStatusTimer();
    const now = timers ? timers.now() : Date.now();
    const status = statusView.now();
    const statusUntil = status.is === "ready" ? status.value.paused?.until : undefined;
    if (statusUntil !== undefined && statusUntil > now && timers) {
      cancelStatusTimer = scheduleAt(
        statusUntil,
        () => {
          if (closed) return;
          stopStatus();
          statusView.close();
          statusView = client.watch("system.status", {});
          stopStatus = statusView.changed(update);
          update();
        },
        timers,
      );
    } else {
      cancelStatusTimer = () => {};
    }

    cancelProjectsTimer();
    const projects = projectsView.now();
    const projectUntils = projects.is === "ready" ? projects.value.flatMap((p) => (p.pause?.until !== undefined && p.pause.until > now ? [p.pause.until] : [])) : [];
    const nextProjectUntil = projectUntils.length > 0 ? Math.min(...projectUntils) : undefined;
    if (nextProjectUntil !== undefined && timers) {
      cancelProjectsTimer = scheduleAt(
        nextProjectUntil,
        () => {
          if (closed) return;
          stopProjects();
          projectsView.close();
          projectsView = client.watch("project.list", {});
          stopProjects = projectsView.changed(update);
          update();
        },
        timers,
      );
    } else {
      cancelProjectsTimer = () => {};
    }
  };

  const update = () => {
    if (closed) return;
    armTimers();
    state.set(readState());
  };

  stopProjects = projectsView.changed(update);
  stopStatus = statusView.changed(update);
  const stopConnection = client.live.state.changed(update);
  const stopLive = client.live.follow(["overview"], (event) => {
    if (event.is === "asks") {
      liveAsks = event.open;
      update();
    }
  });
  armTimers();

  return {
    now: state.now,
    changed: state.changed,
    async pause(on, project, options) {
      problems = [];
      update();
      const result = await client.call("system.pause", {
        on,
        ...(project && { project }),
        ...(options?.until !== undefined && { until: options.until }),
        ...(options?.note && { note: options.note }),
      });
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
      cancelStatusTimer();
      cancelProjectsTimer();
      stopProjects();
      stopStatus();
      stopConnection();
      stopLive();
      projectsView.close();
      statusView.close();
    },
  };
};
