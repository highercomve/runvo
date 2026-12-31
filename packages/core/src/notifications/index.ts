import type {
  Actor,
  AskId,
  AskKind,
  PushDelivery,
  PushMessage,
  PushNotice,
  PushQueue,
  RunId,
  RunState,
  StepName,
  Time,
  UserId,
} from "../types";

const wording: Record<AskKind | "quota", { action: string; one: string; many: string }> = {
  approval: { action: "needs approval", one: "approval", many: "approvals" },
  question: { action: "asks a question", one: "question", many: "questions" },
  permission: {
    action: "needs permission",
    one: "permission request",
    many: "permission requests",
  },
  work_limit: { action: "reached the work limit", one: "work limit", many: "work limits" },
  quota: { action: "reached the usage limit", one: "usage limit", many: "usage limits" },
  finish: { action: "is ready to finish", one: "finish request", many: "finish requests" },
  knowledge: {
    action: "has a knowledge suggestion",
    one: "knowledge suggestion",
    many: "knowledge suggestions",
  },
  start: { action: "needs a start decision", one: "start request", many: "start requests" },
  quota_switch: { action: "reached its usage limit", one: "model change", many: "model changes" },
  model_pick: {
    action: "is waiting for a model",
    one: "model selection",
    many: "model selections",
  },
  tool_busy: {
    action: "is waiting for a tool login",
    one: "tool login wait",
    many: "tool login waits",
  },
  sign_in: { action: "needs sign-in", one: "sign-in request", many: "sign-in requests" },
  unclear: { action: "is unclear", one: "unclear step", many: "unclear steps" },
};

const MINUTE = 60_000;
const RETRY = [2_000, 8_000, 30_000];

function name(value: string) {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}]/gu, " "))
    .slice(0, 120)
    .join("");
}

export const notificationRules = {
  shownInChat(kind: AskKind) {
    return (
      kind === "question" ||
      kind === "permission" ||
      kind === "approval" ||
      kind === "work_limit" ||
      kind === "quota_switch"
    );
  },
  minute: MINUTE,
  cooldown(queue: PushQueue, now: Time) {
    return queue.active ? 0 : Math.max(0, queue.nextAt - now);
  },
  sending(queue: PushQueue, active: PushDelivery, willSend: boolean, now: Time): PushQueue {
    const nextAt =
      willSend && active.items.some((item) => !("test" in item)) ? now + MINUTE : queue.nextAt;
    return { pending: queue.active ? queue.pending : [], active, nextAt };
  },
  sent(active: PushDelivery, retry: string[], nextAt: Time, now: Time) {
    const delay = retry.length ? RETRY[active.failures] : undefined;
    return {
      delay: delay ?? Math.max(0, nextAt - now),
      active:
        delay === undefined
          ? undefined
          : { ...active, devices: retry, failures: active.failures + 1 },
    };
  },
  askGroup: (user: UserId, ask: AskId, run?: RunId, step?: StepName) =>
    run && step ? `${user}/run/${run}/${step}` : `${user}/ask/${ask}`,
  failureGroup: (user: UserId, run: RunId) => `${user}/failed/${run}`,
  failed(before: RunState, now: RunState, by: Actor) {
    if (before !== "failed" && now === "failed") return "user" in by ? by.user : by.setUpBy;
  },
  waits: (state: string, until: Time | undefined, now: Time) =>
    state === "open" && (until === undefined || until > now),
  message(
    items: PushNotice[],
    tag: string,
    pipeline?: string,
    step?: string,
  ): PushMessage | undefined {
    const first = items[0];
    if (!first) return undefined;
    const title = pipeline ? name(pipeline) : "Runvo";
    const { kind } = first;
    if (kind === "backup") return { title, body: first.text, path: "/backups", tag };
    if (kind === "secret_inbox")
      return {
        title,
        body: "A program needs a secret. Open the Inbox to give it.",
        path: "/inbox",
        tag,
      };
    if (kind === "chat")
      return {
        title,
        body: first.secret
          ? "The main agent needs a secret. Open Chat to give it."
          : "The main agent is waiting for you.",
        path: `/chat?conversation=${first.conversation}`,
        tag,
      };
    if (kind === "test") return { title, body: "Test notification", path: "/inbox", tag };
    if (kind === "failed" || kind === "ending") {
      const state =
        kind === "failed"
          ? "Run failed"
          : first.ending === "unclear"
            ? "Run ended unclear"
            : first.ending === "couldnt_check"
              ? "Run couldn’t check"
              : `Run ${first.ending}`;
      return {
        title,
        body: first.why ? `${state}\n${first.why}` : state,
        path: `/runs/${first.run}`,
        tag,
      };
    }
    if (items.length === 1) {
      const body = step ? `${name(step)} ${wording[kind].action}` : wording[kind].one;
      return { title, body, path: `/inbox?ask=${first.ask}`, tag };
    }
    const counts = new Map<AskKind | "quota", number>();
    for (const { kind } of items) {
      if (
        kind !== "failed" &&
        kind !== "ending" &&
        kind !== "test" &&
        kind !== "backup" &&
        kind !== "chat" &&
        kind !== "secret_inbox"
      )
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    const list = Array.from(
      counts,
      ([type, count]) => `${count} ${count === 1 ? wording[type].one : wording[type].many}`,
    ).join(", ");
    return {
      title,
      body: step ? `${name(step)} · ${list}` : list,
      path: `/inbox?group=${first.ask}`,
      tag,
    };
  },
};
