import { credentialInText, id, reached } from "@runvo/core";
import type { Ports, Row, TelegramUpdate, Tx } from "@runvo/ports";
import { explainerMask } from "../../connections";
import { botOf, codeHash, DAY, openBot, standby, telegramProblem, wake } from "./settings";

export function activeBot({ telegram, store }: Ports) {
  if (!telegram || telegram.development) return;
  return store.read((tx) => {
    const row = botOf(tx);
    return row?.on && row.sealed && !standby(tx) && !tx.table("settings").get("locked")
      ? row
      : undefined;
  });
}

export function saveMessage(tx: Tx, row: Row<"telegram_messages">, notBefore = row.at) {
  tx.table("telegram_messages").add(row);
  requeueMessage(tx, row.id, notBefore);
}

export function requeueMessage(tx: Tx, message: string, notBefore: number) {
  tx.jobs.add({
    key: `telegram:message:${message}`,
    notBefore,
    job: { do: "telegram_message", message },
  });
}

function receive(
  { store, clock, vault }: Ports,
  row: Row<"telegram_bot">,
  updates: TelegramUpdate[],
  token: string,
  oldOffset?: number,
) {
  let offset = oldOffset;
  for (const { id: remote, direct } of updates.sort((a, b) => a.id - b.id)) {
    if (offset !== undefined && remote < offset) continue;
    offset = remote + 1;
    if (!direct) continue;
    const current = store.read(botOf);
    if (
      !current?.on ||
      current.generation !== row.generation ||
      (current.offset !== undefined &&
        current.offsetAt !== undefined &&
        clock.now() - current.offsetAt < DAY &&
        remote < current.offset)
    )
      continue;
    const pairing = current.pairing;
    const at = clock.now();
    const isPairing =
      !current.account &&
      pairing &&
      pairing.until > at &&
      pairing.tries < 5 &&
      !!direct.text &&
      !direct.text.startsWith("/") &&
      !direct.callback;
    if (!isPairing && current.account?.id !== direct.account) continue;
    const name = isPairing
      ? store
          .read((tx) => explainerMask(tx, vault)(direct.name.replaceAll(token, "***")))
          .replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "�")
          .slice(0, 120)
      : "";
    const linked = isPairing && pairing.hash === codeHash(direct.text?.trim() ?? "");
    const saved = store.change((tx) => {
      const fresh = botOf(tx);
      if (!fresh?.on || fresh.generation !== current.generation || standby(tx)) return false;
      const table = tx.table("telegram_updates");
      const request = id<"request">().parse(clock.newId());
      if (isPairing) {
        tx.table("telegram_bot").replace(fresh, {
          ...fresh,
          offset,
          offsetAt: at,
          pairing: linked ? undefined : { ...pairing, tries: pairing.tries + 1 },
          ...(linked && {
            account: { id: direct.account, name: name || direct.account, user: pairing.user },
          }),
        });
        if (linked) {
          table.add({ id: request, at, remote, generation: fresh.generation });
          saveMessage(tx, {
            id: request,
            at,
            generation: fresh.generation,
            text: "Telegram is linked to Runvo. Send /help for commands.",
          });
          wake(tx, at);
        }
      } else {
        tx.table("telegram_bot").replace(fresh, { ...fresh, offset, offsetAt: at });
        const secretNotice =
          direct.replyTo !== undefined &&
          tx
            .table("telegram_messages")
            .find({ generation: fresh.generation, remote: direct.replyTo })
            .some(({ items }) => items?.some((item) => "secretRequest" in item));
        const typed = direct.text;
        if (secretNotice || direct.secretReply || (typed && credentialInText(typed))) {
          saveMessage(tx, {
            id: request,
            at,
            generation: fresh.generation,
            text: "Open Runvo to give a secret. Telegram cannot receive secret answers.",
          });
          return true;
        }
        table.add({
          id: request,
          at,
          remote,
          generation: fresh.generation,
          text: direct.text?.replaceAll(token, "***").slice(0, 4096),
          replyTo: direct.replyTo,
          replyRef: direct.replyRef,
          callback: direct.callback,
        });
        tx.jobs.add({
          key: `telegram:update:${request}`,
          job: { do: "telegram_update", update: request },
        });
      }
      return true;
    });
    if (saved) reached("server.telegram_update_saved");
  }
  return offset;
}

export function telegramPause(failures: number, retryAfter = 0) {
  return Math.max(Math.min(300_000, 1000 * 2 ** Math.min(failures, 9)), retryAfter * 1000);
}

export function pollTelegram(ports: Ports, locked: () => boolean) {
  const { store, clock, telegram } = ports;
  if (!telegram || telegram.development) return { stop: async () => {} };
  const closing = new AbortController();
  let request: AbortController | undefined;
  let interrupt = () => {};
  let generation: string | undefined;
  let current: Row<"telegram_bot"> | undefined;

  function fresh() {
    const row = locked() ? undefined : activeBot(ports);
    if (row?.generation !== current?.generation) {
      current = row;
      request?.abort();
      interrupt();
    }
    return row;
  }
  const unsaved = store.saved(() => void fresh());
  function pause(ms: number) {
    return new Promise<void>((done) => {
      const cancel = clock.after(ms, done);
      interrupt = () => {
        cancel();
        done();
      };
    });
  }

  function status(row: Row<"telegram_bot">, problem?: string) {
    const observed = store.read(botOf);
    if (observed?.generation !== row.generation || observed.problem === problem) return;
    store.change((tx) => {
      const fresh = botOf(tx);
      if (fresh?.generation !== row.generation) return;
      tx.table("telegram_bot").replace(fresh, { ...fresh, problem });
      wake(tx, clock.now());
    });
  }

  const polling = (async () => {
    let offset: number | undefined;
    let offsetAt: number | undefined;
    let failures = 0;
    let prepared = false;
    while (!closing.signal.aborted) {
      try {
        const row = fresh();
        if (!row) {
          await pause(2_000);
          continue;
        }
        if (generation !== row.generation) {
          generation = row.generation;
          offset = row.offset;
          offsetAt = row.offsetAt;
          prepared = false;
          failures = 0;
        }
        request = new AbortController();
        const bot = openBot(ports, row, request.signal);
        if (!bot) {
          status(row, "Runvo couldn't read the bot token. Save it again.");
          await pause(30_000);
          continue;
        }
        if (!prepared) {
          const answer = await bot.channel.deleteWebhook();
          if (request.signal.aborted || closing.signal.aborted) continue;
          if (!answer.ok) {
            status(row, telegramProblem(answer));
            await pause(telegramPause(failures++, answer.retryAfter));
            continue;
          }
          prepared = true;
        }
        if (offsetAt !== undefined && clock.now() - offsetAt >= DAY) offset = undefined;
        const answer = await bot.channel.updates(offset);
        if (request.signal.aborted || closing.signal.aborted) continue;
        if (!answer.ok) {
          status(row, telegramProblem(answer));
          await pause(telegramPause(failures++, answer.retryAfter));
          continue;
        }
        status(row);
        failures = 0;
        if (answer.value.length) {
          offset = receive(ports, row, answer.value, bot.token, offset);
          offsetAt = clock.now();
        }
      } catch {
        if (!closing.signal.aborted) await pause(telegramPause(failures++));
      }
    }
  })();

  return {
    async stop() {
      closing.abort();
      request?.abort();
      interrupt();
      unsaved();
      await polling;
    },
  };
}
