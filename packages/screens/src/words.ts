import type * as api from "@runvo/api";
import type * as c from "@runvo/core";
import type { Words } from "./interfaces";

const stateLabels: Record<
  api.StepView["state"] | c.RunState | "couldnt_check",
  { label: string; tone: "quiet" | "busy" | "good" | "bad" | "asks" }
> = {
  queued: { label: "Queued", tone: "quiet" },
  waiting: { label: "Waiting", tone: "quiet" },
  pending: { label: "Ready", tone: "quiet" },
  starting: { label: "Starting", tone: "busy" },
  running: { label: "Running", tone: "busy" },
  waiting_input: { label: "Waiting for you", tone: "asks" },
  collecting: { label: "Saving", tone: "busy" },
  succeeded: { label: "Done", tone: "good" },
  failed: { label: "Failed", tone: "bad" },
  couldnt_check: { label: "Couldn’t check", tone: "asks" },
  stopped: { label: "Stopped", tone: "quiet" },
  replaced: { label: "Replaced", tone: "quiet" },
  interrupted: { label: "Interrupted", tone: "bad" },
  lost: { label: "Unclear", tone: "asks" },
  skipped: { label: "Skipped", tone: "quiet" },
};

function buttonLabel(button: c.Button): string {
  switch (button.name) {
    case "stop_run":
      return "Stop run";
    case "resume_run":
      return "Resume run";
    case "restart_run":
      return "Restart run";
    case "stop_step":
      return button.step ? `Stop ${button.step}` : "Stop step";
    case "resume_step":
      return button.step ? `Resume ${button.step}` : "Resume step";
    case "restart_step":
      return button.step ? `Restart ${button.step}` : "Restart step";
    case "continue_anyway":
      return button.step ? `Continue anyway without ${button.step}` : "Continue anyway";
    case "fix_failure":
      return "Fix this failure";
    case "next_model":
      return "Go on with another model";
    case "try_now":
      return "Try now";
  }
}

export const words: Words = {
  state(state) {
    return stateLabels[state];
  },
  button(button) {
    const parts: string[] = [];
    if (button.runsAgain.length > 0) parts.push(`Runs again: ${button.runsAgain.join(", ")}.`);
    if (button.warning) parts.push(button.warning);
    return {
      label: buttonLabel(button),
      ...(parts.length > 0 && { explains: parts.join(" ") }),
    };
  },
  time(from, now) {
    const diff = now - from;
    const future = diff < -5_000;
    const seconds = Math.floor(Math.abs(diff) / 1000);
    if (seconds < 5) return "just now";
    const format = (n: number, unit: string) => (future ? `in ${n}${unit}` : `${n}${unit} ago`);
    if (seconds < 60) return format(seconds, "s");
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return format(minutes, "m");
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return format(hours, "h");
    const days = Math.floor(hours / 24);
    return format(days, "d");
  },
};
