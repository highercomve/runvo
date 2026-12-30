import * as c from "@runvo/core";
import { box } from "./box";
import type { GettingStarted, GettingStartedStep, HomeScreen, OpenScreen } from "./interfaces";
import { scheduleAt, type TimerApi } from "./time";

const EXAMPLE_NAME = "Hello";
const ACTIVE_OR_DONE_STATES: readonly c.RunState[] = ["queued", "running", "waiting", "succeeded"];

export const openHome = (
  client: Parameters<OpenScreen<null, HomeScreen>>[0],
  _device: Parameters<OpenScreen<null, HomeScreen>>[1],
  _input: null,
  timers?: TimerApi,
): HomeScreen => {
  let projectsView = client.watch("project.list", {});
  let statusView = client.watch("system.status", {});
  const succeededRunsView = client.watch("run.list", { state: "succeeded" });
  const settingsView = client.watch("system.settings", {});
  let liveAsks: number | undefined;
  let problems: c.Problem[] = [];
  let runningExample = false;
  let exampleInFlight:
    | Promise<c.Result<{ run?: c.RunId; waitsFor?: c.AskId; checking?: string }>>
    | undefined;
  let closed = false;
  let cancelStatusTimer = () => {};
  let cancelProjectsTimer = () => {};
  let stopProjects = () => {};
  let stopStatus = () => {};

  const computeGettingStarted = (
    projects: ReturnType<typeof projectsView.now>,
    status: ReturnType<typeof statusView.now>,
    succeededRuns: ReturnType<typeof succeededRunsView.now>,
    settings: ReturnType<typeof settingsView.now>,
    paused: string | undefined,
  ): GettingStarted | undefined => {
    if (
      projects.is !== "ready" ||
      status.is !== "ready" ||
      succeededRuns.is !== "ready" ||
      settings.is !== "ready"
    )
      return undefined;
    const recoveryDone = status.value.recoveryConfirmed;
    const projectDone = projects.value.length > 0;
    const exampleDone = succeededRuns.value.items.length > 0;
    const allDone = recoveryDone && projectDone && exampleDone;
    const hidden = settings.value.onboardingHidden === true;
    const blocked: GettingStarted["blocked"] = status.value.standby
      ? "standby"
      : status.value.locked !== undefined
        ? "locked"
        : paused !== undefined
          ? "paused"
          : undefined;
    const raw: Omit<GettingStartedStep, "next">[] = [
      {
        id: "recovery",
        title: "Save your recovery key",
        why: "It opens your secrets again if you restore a backup.",
        done: recoveryDone,
        button: recoveryDone ? "Manage key" : "Save recovery key",
      },
      {
        id: "project",
        title: "Make your first project",
        why: "Projects group your pipelines and runs together.",
        done: projectDone,
        button: projectDone ? "Open project" : "Create project",
      },
      {
        id: "example",
        title: "Run an example",
        why: "Try a small script step to see Runvo working end to end.",
        done: exampleDone,
        button: "Run example",
      },
    ];
    let assignedNext = false;
    const steps: GettingStartedStep[] = raw.map((step) => {
      const next = !assignedNext && !step.done;
      if (next) assignedNext = true;
      return { ...step, next };
    });
    return { steps, hidden, allDone, ...(blocked !== undefined && { blocked }) };
  };

  const readState = () => {
    const projects = projectsView.now();
    const status = statusView.now();
    const succeededRuns = succeededRunsView.now();
    const settings = settingsView.now();
    const now = timers ? timers.now() : Date.now();
    const openAsks =
      liveAsks ??
      (projects.is === "ready" ? projects.value.reduce((sum, p) => sum + p.asks, 0) : 0);
    const runningCount =
      projects.is === "ready" ? projects.value.reduce((sum, p) => sum + p.running, 0) : 0;
    const rawPause = status.is === "ready" ? status.value.paused : undefined;
    const pauseInfo =
      rawPause && (rawPause.until === undefined || now < rawPause.until) ? rawPause : undefined;
    const paused = pauseInfo ? (pauseInfo.note ?? "Paused") : undefined;
    const stopping = status.is === "ready" ? status.value.stopping : undefined;
    const locked = status.is === "ready" ? status.value.locked : undefined;
    const standby = status.is === "ready" ? status.value.standby : undefined;
    const gettingStarted = computeGettingStarted(projects, status, succeededRuns, settings, paused);
    return {
      projects,
      openAsks,
      runningCount,
      ...(status.is === "ready" && status.value.updating && { updating: true as const }),
      ...(paused !== undefined && { paused }),
      ...(pauseInfo !== undefined && { pauseInfo }),
      ...(stopping !== undefined && { stopping }),
      ...(locked !== undefined && { locked }),
      ...(standby !== undefined && { standby }),
      ...(gettingStarted !== undefined && { gettingStarted }),
      runningExample,
      ...(status.is === "ready" &&
        status.value.backupProblem && { backupProblem: status.value.backupProblem }),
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
    const projectUntils =
      projects.is === "ready"
        ? projects.value.flatMap((p) =>
            p.pause?.until !== undefined && p.pause.until > now ? [p.pause.until] : [],
          )
        : [];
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
  const stopSucceededRuns = succeededRunsView.changed(update);
  const stopSettings = settingsView.changed(update);
  const stopConnection = client.live.state.changed(update);
  const stopLive = client.live.follow(["overview"], (event) => {
    if (event.is === "asks") {
      liveAsks = event.open;
      update();
    }
  });
  armTimers();

  const doRunExample = async (): Promise<
    c.Result<{ run?: c.RunId; waitsFor?: c.AskId; checking?: string }>
  > => {
    const current = readState();
    if (current.standby) return c.refuse("paused", "This copy is waiting to go live.");
    if (current.locked !== undefined) return c.refuse("locked", current.locked);
    if (current.paused !== undefined)
      return c.refuse("paused", "Runvo is paused. Go on first to run the example.");
    if (current.projects.is !== "ready" || current.projects.value.length === 0)
      return c.refuse("invalid", "Make a project first.");
    const project = current.projects.value[0];
    if (!project) return c.refuse("invalid", "Make a project first.");

    const listed = await client.call("pipeline.list", { project: project.id });
    if (!listed.ok) return listed;
    let pipelineId = listed.value.items.find((item) => item.name === EXAMPLE_NAME)?.id;
    if (!pipelineId) {
      const examples = await client.call("pipeline.examples", {});
      if (!examples.ok) return examples;
      const hello = examples.value.find((item) => item.name === EXAMPLE_NAME);
      if (!hello) return c.refuse("not_found", "The Hello example is not available.");
      const saved = await client.call("pipeline.save", { project: project.id, yaml: hello.yaml });
      if (!saved.ok) return saved;
      pipelineId = saved.value.id;
    }

    // Reuse an active or succeeded run so a reload after a lost reply does not start a second one.
    const runs = await client.call("run.list", { project: project.id, pipeline: pipelineId });
    if (!runs.ok) return runs;
    const existing = runs.value.items.find((run) => ACTIVE_OR_DONE_STATES.includes(run.state));
    if (existing) return c.ok({ run: existing.id });

    return client.call("start.now", { pipeline: pipelineId, inputs: {} });
  };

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
    async setGettingStartedHidden(hidden) {
      problems = [];
      update();
      const result = await client.call("system.save_settings", { onboardingHidden: hidden });
      if (!result.ok) {
        problems = result.problems;
        update();
      }
    },
    runExample() {
      if (exampleInFlight) return exampleInFlight;
      problems = [];
      runningExample = true;
      update();
      const promise = doRunExample()
        .then((result) => {
          if (!result.ok) problems = result.problems;
          return result;
        })
        .finally(() => {
          exampleInFlight = undefined;
          runningExample = false;
          update();
        });
      exampleInFlight = promise;
      return promise;
    },
    close() {
      closed = true;
      cancelStatusTimer();
      cancelProjectsTimer();
      stopProjects();
      stopStatus();
      stopSucceededRuns();
      stopSettings();
      stopConnection();
      stopLive();
      projectsView.close();
      statusView.close();
      succeededRunsView.close();
      settingsView.close();
    },
  };
};
