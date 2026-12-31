import type { Client } from "@runvo/client";
import { box } from "./box";
import type { DesktopNotificationDevice, DesktopNotificationState, Device } from "./interfaces";

type State = {
  saved: boolean;
  enabled: boolean;
  busy: boolean;
  blocked?: string;
  problem?: string;
  notice?: string;
};

export function openNotifications(client: Client, device: Device) {
  const push = device.push;
  const state = box<State>({
    saved: false,
    enabled: false,
    busy: Boolean(push),
    blocked:
      push?.blocked() ?? (push ? undefined : "This browser doesn't support push notifications."),
  });
  let closed = false;
  const update = (next: Partial<State>) => {
    if (!closed) state.set({ ...state.now(), ...next });
  };
  const id = push?.id();
  const work = async (action: () => Promise<void>) => {
    update({ busy: true, problem: undefined, notice: undefined });
    try {
      await action();
    } catch {
      update({ problem: "Couldn't change notifications on this device. Try again." });
    } finally {
      update({ busy: false });
    }
  };

  const refresh = async () => {
    if (!push || !id) return;
    const result = await client.call("notification.status", { device: id });
    if (!result.ok) return update({ problem: result.problems[0]?.text });
    const blocked =
      push.blocked() ?? (result.value.standby ? "Go live to turn on notifications." : undefined);
    update({
      saved: result.value.enabled,
      blocked,
      enabled: result.value.enabled && !blocked && (await push.subscribed()),
    });
  };
  if (push && id) void work(refresh);
  return {
    now: state.now,
    changed: state.changed,
    close: () => {
      closed = true;
    },
    async enable() {
      if (!push || !id || state.now().busy || state.now().blocked) return;
      await work(async () => {
        if (!(await push.askPermission()))
          return update({
            blocked: push.blocked(),
            problem: "Permission to show notifications wasn't granted.",
          });
        const key = await client.call("notification.prepare", {});
        if (!key.ok) return update({ problem: key.problems[0]?.text });
        const subscription = await push.subscribe(key.value.publicKey);
        const result = await client.call("notification.enable", { device: id, ...subscription });
        if (!result.ok) {
          await push.unsubscribe().catch(() => {});
          return update({ problem: result.problems[0]?.text });
        }
        update({ saved: true, enabled: true });
      });
    },
    async disable() {
      if (!push || !id || state.now().busy) return;
      await work(async () => {
        const result = await client.call("notification.disable", { device: id });
        if (!result.ok) return update({ problem: result.problems[0]?.text });
        update({ saved: false, enabled: false });
        await push.unsubscribe();
      });
    },
    async testPush() {
      if (!id || state.now().busy || !state.now().enabled) return;
      await work(async () => {
        const result = await client.call("notification.test", { device: id });
        if (result.ok) return update({ notice: "Test notification queued." });
        if (result.problems.some(({ code }) => code === "not_found")) {
          update({ saved: false, enabled: false });
          await refresh();
        }
        update({ problem: result.problems[0]?.text });
      });
    },
  };
}

type DesktopCard = {
  text: string;
  enabled: boolean;
  canToggle: boolean;
  confirm: boolean;
  problem?: string;
};

export function openDesktopNotifications(client: Client, device: DesktopNotificationDevice) {
  let desktop = device.now();
  let status: { enabled: boolean; standby: boolean } | undefined;
  let statusProblem: string | undefined;
  let problem: string | undefined;
  let busy = false;
  let confirm = false;
  let closed = false;
  let checking: DesktopNotificationState | undefined;
  const idOf = (value: DesktopNotificationState | undefined) =>
    value && "id" in value ? value.id : undefined;
  const initial: DesktopCard = {
    text: "Checking this desktop…",
    enabled: false,
    canToggle: false,
    confirm: false,
  };
  const state = box(initial);
  function update() {
    if (closed) return;
    const enabled = status?.enabled ?? false;
    const blocked =
      desktop && "blocked" in desktop
        ? desktop.blocked
        : status?.standby && !enabled
          ? "Go live to turn on notifications."
          : undefined;
    const text =
      blocked ??
      (enabled
        ? status?.standby
          ? "Paused on this desktop. Go live to resume notifications."
          : "On for this desktop."
        : !desktop || (idOf(desktop) && !status && !statusProblem)
          ? initial.text
          : "Off for this desktop.");
    state.set({
      text,
      enabled,
      canToggle: !busy && !!idOf(desktop) && (enabled || (!blocked && !!status)),
      confirm,
      problem: problem ?? statusProblem,
    });
  }

  async function refresh() {
    const current = desktop;
    if (closed || busy || !current || !("id" in current) || checking === current) return;
    const { id } = current;
    checking = current;
    const result = await client.call("notification.desktop_status", { id });
    if (checking !== current || closed) return;
    checking = undefined;
    if (result.ok) {
      if (result.value.enabled !== (status?.enabled ?? false)) device.wake();
      status = result.value;
      statusProblem = undefined;
    } else statusProblem = result.problems[0]?.text;
    update();
  }

  const stop = device.changed(() => {
    const current = device.now();
    if (idOf(current) !== idOf(desktop)) {
      checking = undefined;
      status = undefined;
      statusProblem = undefined;
      confirm = false;
    }
    desktop = current;
    update();
    void refresh();
  });
  update();
  void refresh();

  async function toggle(on: boolean) {
    if (busy || !desktop || !("id" in desktop)) return;
    const { id, fingerprint } = desktop;
    busy = true;
    checking = undefined;
    confirm = false;
    problem = undefined;
    update();
    try {
      if (on && !(await device.prepare(id))) {
        problem = "Couldn't prepare desktop notifications. Try again.";
        return;
      }
      if (closed || idOf(desktop) !== id) return;
      const result = await client.call(
        "notification.desktop_switch",
        on ? { id, on, fingerprint } : { id, on },
      );
      if (closed || idOf(desktop) !== id) return;
      if (!result.ok) {
        if (result.problems[0]?.code === "changed_meanwhile") device.wake();
        problem = result.problems[0]?.text;
      } else {
        status = { enabled: on, standby: false };
        device.wake();
      }
    } finally {
      busy = false;
      update();
      void refresh();
    }
  }

  return {
    now: state.now,
    changed: state.changed,
    refresh,
    close() {
      closed = true;
      stop();
    },
    choose() {
      if (!state.now().canToggle) return;
      if (state.now().enabled) return toggle(false);
      confirm = true;
      update();
    },
    cancel() {
      confirm = false;
      update();
    },
    allow() {
      if (confirm && state.now().canToggle) return toggle(true);
    },
  };
}
