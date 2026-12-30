import type { Client } from "@runvo/client";
import { box } from "./box";
import type { Device } from "./interfaces";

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
