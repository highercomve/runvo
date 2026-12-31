import { SECRET_CHAT_NOTICE, SECRET_INBOX_NOTICE } from "@runvo/core";
import type { Telegram, TelegramButton, TelegramResult, TelegramUpdate } from "@runvo/ports";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? { ...value } : {};
}

const string = (value: unknown) => (typeof value === "string" ? value : undefined);

const integer = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function readUpdate(value: unknown): TelegramUpdate[] {
  const update = record(value);
  const id = integer(update.update_id);
  if (id === undefined) return [];
  const callback = record(update.callback_query);
  const message = record(callback.message ?? update.message);
  const from = record(callback.from ?? message.from);
  const chat = record(message.chat);
  const account = integer(from.id);
  if (
    chat.type !== "private" ||
    account === undefined ||
    account !== chat.id ||
    from.is_bot !== false ||
    message.sender_chat ||
    message.is_automatic_forward ||
    message.via_bot
  )
    return [{ id }];
  const name = [string(from.first_name), string(from.last_name)].filter(Boolean).join(" ");
  const text = string(message.text);
  const quoted = record(message.reply_to_message);
  const replyTo = integer(quoted.message_id);
  const quotedBot = record(quoted.from).is_bot === true;
  const secretReply =
    quotedBot &&
    [SECRET_CHAT_NOTICE, SECRET_INBOX_NOTICE].some((notice) =>
      string(quoted.text)?.startsWith(notice),
    );
  const replyRef = quotedBot
    ? /\nReply reference: ([\w-]+\/[a-f0-9]{16})$/.exec(string(quoted.text) ?? "")?.[1]
    : undefined;
  const callbackId = string(callback.id);
  const data = string(callback.data);
  const messageId = integer(message.message_id);
  const direct = { account: String(account), name };
  if (update.callback_query)
    return [
      {
        id,
        ...(callbackId &&
          data &&
          messageId !== undefined && {
            direct: { ...direct, callback: { id: callbackId, data, message: messageId } },
          }),
      },
    ];
  return [
    {
      id,
      direct: {
        ...direct,
        text,
        replyTo,
        ...(secretReply && { secretReply: true }),
        ...(replyRef && { replyRef }),
      },
    },
  ];
}

const keyboard = (buttons: TelegramButton[]) => ({
  inline_keyboard: buttons.map(({ label, id }) => [{ text: label, callback_data: id }]),
});

const contents = (to: string, text: string, buttons: TelegramButton[]) => ({
  chat_id: to,
  text,
  link_preview_options: { is_disabled: true },
  reply_markup: keyboard(buttons),
});

const truth = (value: unknown) => (value === true ? true : undefined);

export function telegramConnect(
  fetchApi: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Telegram["connect"] {
  return (token, signal) => {
    async function call<T>(
      method: string,
      body: object,
      read: (value: unknown) => T | undefined,
      timeout = 7_000,
    ): Promise<TelegramResult<T>> {
      try {
        const deadline = AbortSignal.timeout(timeout);
        const response = await fetchApi(`https://api.telegram.org/bot${token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
        const answer = record(await response.json().catch(() => undefined));
        if (response.ok && answer.ok === true) {
          const value = read(answer.result);
          return value === undefined ? { ok: false, status: 0 } : { ok: true, value };
        }
        const retryAfter = integer(record(answer.parameters).retry_after);
        const status = integer(answer.error_code) ?? response.status;
        const description = string(answer.description) ?? "";
        const unchanged =
          method === "editMessageText" &&
          status === 400 &&
          (description.startsWith("Bad Request: message is not modified") ||
            description === "Bad Request: message to edit not found");
        return {
          ok: false,
          status,
          ...(retryAfter !== undefined && { retryAfter }),
          ...(unchanged && { unchanged }),
        };
      } catch {
        // Fetch exceptions can contain the request URL, which contains the token.
        return { ok: false, status: 0 };
      }
    }
    return {
      getMe: () =>
        call("getMe", {}, (value) => {
          const bot = record(value);
          return bot.is_bot === true ? (string(bot.username) ?? string(bot.first_name)) : undefined;
        }),
      deleteWebhook: () => call("deleteWebhook", {}, truth),
      updates: (offset) =>
        call(
          "getUpdates",
          { offset, timeout: 25, allowed_updates: ["message", "callback_query"] },
          (value) => (Array.isArray(value) ? value.flatMap(readUpdate) : undefined),
          32_000,
        ),
      send: (to, text, buttons, protect) =>
        call("sendMessage", { ...contents(to, text, buttons), protect_content: protect }, (value) =>
          integer(record(value).message_id),
        ),
      update: (to, message, text, buttons) =>
        call("editMessageText", { ...contents(to, text, buttons), message_id: message }, (value) =>
          value === true || integer(record(value).message_id) !== undefined ? true : undefined,
        ),
      acknowledge: (id, text) =>
        call("answerCallbackQuery", { callback_query_id: id, text }, truth),
    };
  };
}
