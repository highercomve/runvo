import type * as api from "@runvo/api";
import type { Client } from "@runvo/client";
import type * as c from "@runvo/core";
import { ok } from "@runvo/core";
import { box } from "./box";
import type { Device, InboxScreen } from "./interfaces";

const draftKey = (id: c.AskId) => `runvo.inbox.draft.${id}`;

export function workLimitButtons(ask: Pick<api.Ask, "choices"> & { kind?: api.Ask["kind"] }) {
  const [goOn = "Go on", stop = "Stop"] = ask.choices ?? [];
  return {
    goOn,
    stop,
    accepted:
      ask.kind === "quota_switch"
        ? "Starting again on clean files."
        : ask.choices
          ? "Retry scheduled."
          : "Allowed more work.",
  };
}

/**
 * True when the server refused an answer because the question was already answered or is no longer
 * open.
 */
export function isStaleAskError(problems: c.Problem[]): boolean {
  return problems.some((p) => p.code === "changed_meanwhile" || p.code === "not_found");
}

export function openInbox(
  client: Client,
  device: Device,
  project?: c.ProjectId,
  focus?: c.AskId,
  group?: c.AskId,
): InboxScreen {
  const query = { ...(project && { project }), ...(focus && { focus }), ...(group && { group }) };
  const watched = client.watch("inbox.list", query);
  let pickedId: c.AskId | undefined;
  let draft = "";
  let closed = false;
  let problems: c.Problem[] = [];
  let notice: string | undefined;
  let busy = false;

  const readDraft = (id: c.AskId | undefined): string => {
    if (!id) return "";
    return device.remember.get(draftKey(id)) ?? "";
  };

  const writeDraft = (id: c.AskId | undefined, text: string) => {
    if (!id) return;
    device.remember.set(draftKey(id), text);
  };

  const currentItems = (): api.Ask[] => {
    const view = watched.now();
    return view.is === "ready" ? view.value.items : [];
  };

  const currentPicked = (): api.Ask | undefined => {
    const items = currentItems();
    if (pickedId) {
      const found = items.find((item) => item.id === pickedId);
      if (found) return found;
    }
    return items[0];
  };

  const readState = () => {
    const view = watched.now();
    const picked = currentPicked();
    if (picked && picked.id !== pickedId) {
      pickedId = picked.id;
      draft = readDraft(picked.id);
    }
    const asks =
      view.is === "ready"
        ? ({ is: "ready", value: view.value.items, old: view.old } as const)
        : view;
    return {
      asks,
      ...(view.is === "ready" && { openCount: view.value.openCount }),
      ...(picked !== undefined && { picked }),
      draft,
      busy,
      problems,
      ...(notice !== undefined && { notice }),
    };
  };

  const state = box(readState());
  const update = () => {
    if (!closed) state.set(readState());
  };

  const stopWatch = watched.changed(update);

  const runAction = async (
    ask: api.Ask | undefined,
    work: (target: api.Ask) => Promise<c.Result<null>>,
    clearDraft: boolean,
  ): Promise<c.Result<null>> => {
    if (!ask || busy) return ok(null);
    busy = true;
    problems = [];
    notice = undefined;
    update();
    try {
      const result = await work(ask);
      if (result.ok) {
        if (clearDraft) {
          draft = "";
          writeDraft(ask.id, "");
        }
        return ok(null);
      }
      if (isStaleAskError(result.problems)) {
        notice =
          "This was already answered elsewhere or is no longer waiting. Showing the newest list.";
        void client.call("inbox.list", query);
      }
      problems = result.problems;
      return result;
    } finally {
      busy = false;
      update();
    }
  };

  return {
    now: state.now,
    changed: state.changed,
    pick(id) {
      pickedId = id;
      draft = readDraft(id);
      problems = [];
      notice = undefined;
      update();
    },
    type(text) {
      draft = text;
      const picked = currentPicked();
      writeDraft(picked?.id, text);
      update();
    },
    async answer(textOverride) {
      const picked = currentPicked();
      const text = (textOverride ?? draft).trim();
      if (!picked || !text) return ok(null);
      return runAction(
        picked,
        (target) => client.call("inbox.answer", { id: target.id, text }),
        textOverride === undefined,
      );
    },
    async permit(allow) {
      const picked = currentPicked();
      return runAction(
        picked,
        (target) => client.call("inbox.permit", { id: target.id, allow, basis: target.basis }),
        false,
      );
    },
    async decide(yes, comment) {
      const picked = currentPicked();
      return runAction(
        picked,
        (target) =>
          client.call("inbox.approve", {
            id: target.id,
            approve: yes,
            basis: target.basis,
            ...(comment?.trim() ? { comment: comment.trim() } : {}),
          }),
        false,
      );
    },
    async allowMoreWork(goOn) {
      const picked = currentPicked();
      return runAction(
        picked,
        (target) => client.call("inbox.allow_more_work", { id: target.id, goOn }),
        false,
      );
    },
    async finish() {
      const picked = currentPicked();
      return runAction(picked, (target) => client.call("inbox.finish", { id: target.id }), true);
    },
    ignore: (ids) => client.call("inbox.ignore", { ids }),
    moveBack: (entries) => client.call("inbox.move_back", { entries }),
    close() {
      closed = true;
      stopWatch();
      watched.close();
    },
  };
}

export function openRecoveredMessages(client: Client) {
  type Page = api.Operations["start.held"]["out"];
  let cursor: string | undefined;
  let busy = false;
  let problems: c.Problem[] = [];
  let watched = client.watch("start.held", { recovered: true });
  const state = box({ page: watched.now(), cursor, busy, problems });
  const update = () => state.set({ page: watched.now(), cursor, busy, problems });
  let stop = watched.changed(update);

  function show(next?: string) {
    stop();
    watched.close();
    cursor = next;
    watched = client.watch("start.held", { recovered: true, next });
    stop = watched.changed(update);
    update();
  }

  return {
    now: state.now,
    changed: state.changed,
    newest: () => show(),
    more() {
      const current = watched.now();
      if (current.is === "ready" && current.value.next) show(current.value.next);
    },
    async release(id: Page["items"][number]["id"], start: boolean) {
      if (busy) return;
      busy = true;
      problems = [];
      update();
      try {
        const result = await client.call("start.release", { ids: [id], start });
        if (!result.ok) problems = result.problems;
      } finally {
        busy = false;
        update();
      }
    },
    close() {
      stop();
      watched.close();
    },
  };
}
