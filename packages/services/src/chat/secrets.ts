import type { Operations, SecretCard, SecretRequestStatus } from "@runvo/api";
import {
  type Caller,
  CHAT_SECRET_FOLDER,
  CHAT_SECRET_WAIT,
  type ChatSecretRequest,
  type ConversationId,
  mainTools,
  ok,
  id as parseId,
  type Result,
  reached,
  refuse,
  secretForms,
} from "@runvo/core";
import type { Ports, ReadTx, Row, Tx } from "@runvo/ports";
import { explainerMask, saveSecret } from "../connections";
import { secretNotification } from "../notifications";
import { ownerOf } from "../people";
import { chatChanged, hideIn } from "./state";

type Card = Row<"chat_secrets">;
type Answer = Operations["chat.secret_answer"]["in"];
type FileValue = { name: string; value: string };

export type SecretHandoff = (secret: {
  id: string;
  ms: number;
  files: FileValue[];
}) => Promise<boolean>;

const DAY = 86_400_000;
const LIFE = 900_000;
// Leave time for the answer to cross the tool socket before it closes.
const WAIT = CHAT_SECRET_WAIT - 500;
const stale = () => refuse("changed_meanwhile", "This secret card is closed.");
const missing = () => refuse("not_found", "There is no such secret request.");
const runvoLogin = /password|passkey|recovery[ _-]?key|sign[ _-]?in|login/iu;

const savedValue =
  /\b(?:read|reveal|retrieve|copy|show|give|get)\b.{0,45}\b(?:value of (?:the |an? )?)?(?:saved|stored) secret\b/iu;

const open = (row: Card, now: number) => row.state === "open" && row.at + DAY > now;

export function openSecretCount(tx: ReadTx, conversation: ConversationId | undefined, now: number) {
  return tx
    .table("chat_secrets")
    .find(conversation ? { conversation } : {})
    .filter((row) => row.conversation === conversation && open(row, now)).length;
}

export function chatSecrets({ clock, store, vault }: Ports) {
  type Ticket = { expires: number; files: FileValue[]; timer: ReturnType<typeof clock.after> };
  const tickets = new Map<string, Ticket>();
  const discard = (key: string) => {
    tickets.get(key)?.timer();
    tickets.delete(key);
  };

  function status(row: Card): SecretRequestStatus {
    const state =
      row.state === "open" && !open(row, clock.now())
        ? "expired"
        : row.state === "pending" && !tickets.has(row.id)
          ? "again"
          : row.state;
    return { id: row.id, state, name: row.name };
  }

  const view = (row: Card): SecretCard => ({
    ...status(row),
    message: row.message,
    at: row.at,
    requester: row.requester,
    request: row.request,
    expiresIn: Math.max(0, row.at + DAY - clock.now()),
    ...(!row.conversation && { inbox: true as const }),
  });

  const ours = (tx: ReadTx, who: Caller) =>
    !who.key &&
    "user" in who.actor &&
    who.actor.user === ownerOf(tx)?.id &&
    (who.entry === "app" || who.entry === "public_app");

  function write(tx: Tx, row: Card, next: Card) {
    tx.table("chat_secrets").replace(row, next);
    chatChanged(tx, clock.now());
  }

  function safe(tx: ReadTx, request: ChatSecretRequest) {
    const words = JSON.stringify(request)
      .normalize("NFKC")
      .replace(/[\p{Cf}\p{Cc}]/gu, "");
    return (
      !(/runvo/iu.test(words) && runvoLogin.test(words)) &&
      !savedValue.test(words) &&
      JSON.stringify(hideIn(explainerMask(tx, vault), request)) === JSON.stringify(request)
    );
  }

  function expire(key: string) {
    discard(key);
    store.change((tx) => {
      const row = tx.table("chat_secrets").get(key);
      if (row?.state === "pending") write(tx, row, { ...row, state: "again" });
    });
  }

  function answer(
    tx: Tx,
    who: Caller,
    row: Card,
    input: Answer,
  ): Result<null> | { files: Ticket["files"]; expires: number } {
    if (!open(row, clock.now())) return stale();
    const conversation = row.conversation
      ? tx.table("conversations").get(row.conversation)
      : undefined;
    if (
      row.conversation &&
      (!conversation || conversation.deleted || conversation.stopMark !== row.stopMark)
    )
      return stale();
    let next: Card;
    let files: Ticket["files"] = [];
    if (input.decision === "no") next = { ...row, state: "declined" };
    else {
      const { destination, values } = input;
      if (
        values.length !== row.request.fields.length ||
        row.request.fields.some(({ optional }, i) => !optional && !values[i])
      )
        return refuse("invalid", "Enter every required value.");
      files = row.request.fields.flatMap(({ name }, i) => {
        const value = values[i];
        return value ? [{ name, value }] : [];
      });
      const privateValues = values.filter(
        (value, index) => value && row.request.fields[index]?.secret,
      );
      if (!files.length || privateValues.some((value) => value.length < 4))
        return refuse("invalid", "Enter at least four characters in each secret field you give.");
      const metadata = JSON.stringify([row.request, destination]);
      if (secretForms(privateValues).some((form) => metadata.includes(form)))
        return refuse("invalid", "Keep values out of the names, instructions and link.");
      if (destination.mode === "save") {
        if (
          !tx.table("projects").get(destination.project) ||
          tx.table("projects").get(destination.project)?.removedAt !== undefined
        )
          return refuse("not_found", "Choose an available project.");
        if (
          !row.conversation &&
          (row.request.destination.mode !== "save" ||
            destination.project !== row.request.destination.project ||
            destination.name !== row.request.destination.name)
        )
          return refuse("invalid", "This Inbox card is for the requested name and project.");
        const value =
          row.request.fields.length === 1 && (files[0]?.value.length ?? 0) >= 4
            ? (files[0]?.value ?? "")
            : JSON.stringify(Object.fromEntries(files.map(({ name, value }) => [name, value])));
        const saved = saveSecret(
          tx,
          clock,
          vault,
          who,
          { name: destination.name, project: destination.project, value },
          { basis: input.replaces },
        );
        if (!saved.ok) return saved;
        next = { ...row, state: "saved", name: saved.value.name };
      } else {
        if (!row.conversation)
          return refuse("not_allowed", "External programs can only request a saved secret.");
        next = { ...row, state: "pending", name: files.map(({ name }) => name).join(", ") };
      }
    }
    write(tx, row, { ...next, answered: clock.now() });
    tx.table("audit").add({
      id: clock.newId(),
      at: clock.now(),
      by: who.actor,
      entry: who.entry,
      action: next.state === "saved" ? "secret.save" : "chat.secret_answer",
      allowed: true,
      about:
        next.state === "saved"
          ? `${next.name}, saved in Runvo in project ${input.decision === "give" && input.destination.mode === "save" ? input.destination.project : ""}`
          : next.state === "declined"
            ? "Secret request declined"
            : `${next.name}, use once in chat`,
    });
    return next.state === "pending" ? { files, expires: clock.now() + LIFE } : ok(null);
  }

  function keep(key: string, result: ReturnType<typeof answer>) {
    if ("ok" in result) return result;
    reached("server.chat_secret_answered");
    tickets.set(key, { ...result, timer: clock.after(LIFE, () => expire(key)) });
    return ok(null);
  }

  function take(tx: Tx, row: Card, message: string) {
    const ticket = tickets.get(row.id);
    discard(row.id);
    if (!ticket || ticket.expires <= clock.now()) {
      write(tx, row, { ...row, state: "again" });
      return;
    }
    const conversations = tx.table("conversations");
    const conversation = row.conversation && conversations.get(row.conversation);
    // Before the value leaves: also after a crash the agent's own notes of it are deleted.
    if (conversation?.box)
      conversations.replace(conversation, {
        ...conversation,
        box: { ...conversation.box, secret: true },
      });
    write(tx, row, { ...row, state: "again", target: message });
    return { id: row.id, ms: ticket.expires - clock.now(), files: ticket.files };
  }

  function delivered(ids: string[]) {
    store.change((tx) => {
      for (const key of ids) {
        const row = tx.table("chat_secrets").get(key);
        if (row?.state === "again" && row.target) write(tx, row, { ...row, state: "once" });
      }
    });
  }

  return {
    view(tx: ReadTx, conversation: ConversationId) {
      return tx.table("chat_secrets").find({ conversation }).map(view);
    },
    handlers: {
      async "chat.secret_inbox"(who: Caller) {
        return store.read((tx) =>
          ours(tx, who)
            ? ok(
                tx
                  .table("chat_secrets")
                  .find()
                  .filter(({ program }) => program)
                  .map(view),
              )
            : missing(),
        );
      },
      async "chat.secret_answer"(who: Caller, input: Answer) {
        return keep(
          input.id,
          store.change((tx) => {
            if (!ours(tx, who)) return missing();
            const row = tx.table("chat_secrets").get(input.id);
            return row ? answer(tx, who, row, input) : missing();
          }),
        );
      },
      async "chat.secret_give"(
        who: Caller,
        input: Operations["chat.secret_give"]["in"],
        requestId: string,
      ) {
        const delivery = parseId<"request">().safeParse(requestId).data;
        const id = clock.newId();
        const result = store.change((tx) => {
          if (!ours(tx, who)) return missing();
          const row = tx.table("conversations").get(input.conversation);
          if (!row || row.deleted) return missing();
          if (
            delivery &&
            tx.table("chat_secrets").find({ conversation: row.id, delivery, requester: "You" })
              .length
          )
            return ok(null);
          if (
            tx
              .table("chat_secrets")
              .find({ conversation: row.id })
              .filter(({ id, state }) => state === "pending" && tickets.has(id)).length >= 8
          )
            return refuse(
              "unavailable",
              "There are already eight secrets waiting for the next turn.",
            );
          const request: ChatSecretRequest = {
            purpose: input.note,
            fields: [{ name: input.name, label: input.name, secret: true, optional: false }],
            destination: input.destination,
          };
          if (JSON.stringify(hideIn(explainerMask(tx, vault), request)) !== JSON.stringify(request))
            return refuse("invalid", "Remove credentials from the note and name.");
          const card: Card = {
            id,
            requester: "You",
            delivery,
            conversation: row.id,
            stopMark: row.stopMark,
            request,
            at: clock.now(),
            state: "open",
          };
          tx.table("chat_secrets").add(card);
          const result = answer(tx, who, card, {
            id,
            decision: "give",
            destination: input.destination,
            values: [input.value],
            replaces: input.replaces,
          });
          if ("ok" in result && !result.ok) tx.table("chat_secrets").remove(id);
          return result;
        });
        return keep(id, result);
      },
      async "secret.request"(
        who: Caller,
        request: Operations["secret.request"]["in"],
        delivery: string,
      ) {
        return store.change((tx) => {
          if (who.key?.may !== "use_everything") return missing();
          const { id: program, name } = who.key;
          const table = tx.table("chat_secrets");
          const previous = table.find({ program, delivery })[0];
          if (previous) return ok(status(previous));
          if (!safe(tx, request))
            return refuse(
              "invalid",
              "Ask for a new third-party credential without including any value.",
            );
          if (table.find({ program }).filter((row) => row.at + DAY > clock.now()).length >= 8)
            return refuse("unavailable", "This key reached its daily limit for secret requests.");
          const project = tx.table("projects").get(request.destination.project);
          if (!project || project.removedAt !== undefined) return missing();
          const row: Card = {
            id: clock.newId(),
            program,
            requester: name,
            request,
            delivery,
            at: clock.now(),
            state: "open",
          };
          table.add(row);
          const owner = ownerOf(tx);
          if (owner) secretNotification(tx, clock, owner.id, row);
          chatChanged(tx, clock.now());
          return ok(status(row));
        });
      },
      async "secret.request_status"(
        who: Caller,
        { id }: Operations["secret.request_status"]["in"],
      ) {
        return store.read((tx) => {
          const row = tx.table("chat_secrets").get(id);
          return row && who.key?.may === "use_everything" && row.program === who.key.id
            ? ok(status(row))
            : missing();
        });
      },
    },
    async request(
      conversation: ConversationId,
      message: string,
      delivery: string,
      args: unknown,
      wanted: () => boolean,
      give: SecretHandoff,
    ) {
      const parsed = mainTools.request_secret.input.safeParse(args);
      if (!parsed.success)
        return refuse(
          "invalid",
          "Use the request_secret fields to ask for a third-party credential.",
        );
      if (!wanted()) return stale();
      const started = clock.now();
      const staged = store.change((tx) => {
        const row = tx.table("conversations").get(conversation);
        if (!row || row.deleted || row.box?.stop || row.box?.message !== message) return stale();
        const request = parsed.data;
        if (!safe(tx, request))
          return refuse(
            "invalid",
            "Ask for a new third-party credential without including any value.",
          );
        const table = tx.table("chat_secrets");
        const cards = table.find({ conversation });
        if (cards.some((card) => card.message === message && card.delivery === delivery))
          return refuse("changed_meanwhile", "This turn already made that secret request.");
        if (
          cards.some((row) => open(row, started)) ||
          cards.filter((row) => row.requester !== "You" && row.at + DAY > started).length >= 8
        )
          return refuse(
            "unavailable",
            "This conversation has an open secret request or reached its daily limit.",
          );
        const card: Card = {
          id: clock.newId(),
          conversation,
          message,
          delivery,
          stopMark: row.stopMark,
          at: started,
          requester: row.box.agent,
          state: "open",
          request,
        };
        table.add(card);
        const owner = ownerOf(tx);
        if (owner) secretNotification(tx, clock, owner.id, card);
        chatChanged(tx, started);
        return ok(card.id);
      });
      if (!staged.ok) return staged;
      const key = staged.value;
      while (wanted() && clock.now() - started < WAIT) {
        const latest = store.read((tx) => tx.table("chat_secrets").get(key));
        if (!latest) return stale();
        if (latest.state === "saved" || latest.state === "declined") {
          store.change((tx) => write(tx, latest, { ...latest, target: message }));
          return ok(latest.state === "saved" ? (latest.name ?? "") : "The owner declined.");
        }
        if (latest.state === "pending") {
          const secret = store.change((tx) => take(tx, latest, message));
          if (secret) reached("server.chat_secret_claimed");
          if (!secret || !wanted()) return ok("The secret could not be handed over. Ask again.");
          const deadline = Promise.withResolvers<boolean>();
          const cancel = clock.after(Math.max(0, started + WAIT - clock.now()), () =>
            deadline.resolve(false),
          );
          try {
            if (!(await Promise.race([give(secret).catch(() => false), deadline.promise])))
              return ok("The secret could not be handed over. Ask again.");
          } finally {
            cancel();
          }
          delivered([key]);
          return ok(secretInstructions(secret));
        }
        if (latest.state !== "open") return ok("The secret request closed. Ask again if needed.");
        await new Promise<void>((resolve) =>
          clock.after(Math.min(250, WAIT - (clock.now() - started)), resolve),
        );
      }
      return ok("Go on or end your turn. A later answer will be available with the next turn.");
    },
    next(conversation: ConversationId, message: string) {
      return store.read((tx) => {
        const files: NonNullable<ReturnType<typeof take>>[] = [];
        const notices: string[] = [];
        const receipts: Card[] = [];
        const row = tx.table("conversations").get(conversation);
        for (const card of tx.table("chat_secrets").find({ conversation })) {
          if (
            card.message === message ||
            (card.target && (card.state !== "again" || card.target !== message)) ||
            card.answered === undefined ||
            row?.stopMark !== card.stopMark
          )
            continue;
          if (card.state === "pending" || card.state === "again") {
            const ticket = card.state === "pending" && tickets.get(card.id);
            if (ticket && ticket.expires > clock.now())
              files.push({ id: card.id, ms: ticket.expires - clock.now(), files: ticket.files });
            else notices.push("The secret " + card.name + " is unavailable. Ask again.");
          } else if (card.state === "saved")
            notices.push("The owner saved " + card.name + " in Runvo.");
          else if (card.state === "declined") notices.push("The owner declined a secret request.");
          else continue;
          if (
            !card.message &&
            card.request.purpose &&
            (card.state === "saved" || files.at(-1)?.id === card.id)
          )
            notices.push("Owner’s note for " + card.name + ": " + card.request.purpose);
          receipts.push(card);
        }
        return {
          files,
          notices,
          claim() {
            if (!files.length) return;
            store.change((tx) => {
              for (const { id } of files) {
                const card = tx.table("chat_secrets").get(id);
                if (card?.state === "pending") take(tx, card, message);
              }
            });
            reached("server.chat_secret_claimed");
          },
          confirm() {
            store.change((tx) => {
              for (const { id } of receipts) {
                const card = tx.table("chat_secrets").get(id);
                if (!card) continue;
                const state = card.state === "pending" ? "again" : card.state;
                write(tx, card, { ...card, state, target: message });
              }
            });
          },
        };
      });
    },
    forget(tx: ReadTx, conversation: ConversationId) {
      for (const { id } of tx.table("chat_secrets").find({ conversation })) discard(id);
    },
    lost(tx: Tx, conversation: ConversationId, message: string) {
      for (const card of tx.table("chat_secrets").find({ conversation })) {
        if (
          (card.message === message || card.target === message) &&
          (card.state === "once" || card.state === "pending" || card.state === "again")
        ) {
          discard(card.id);
          write(tx, card, { ...card, state: "again", target: undefined });
        }
      }
    },
    delivered,
  };
}

export function secretInstructions(secret: { id: string; files: { name: string }[] }) {
  return secret.files
    .map(({ name }) => {
      const path = `${CHAT_SECRET_FOLDER}/${secret.id}/${name}`;
      return `${name} is at ${path}. Use it as cmd "$(cat ${path})". Keep the value out of output and files.`;
    })
    .join("\n");
}
